import { isPropertyType } from "@/lib/marketplace/presentation";
import { publicRead } from "@/lib/public-cache";
import { getSqlIfConfigured } from "@/lib/neon/server";
import type {
  BlogPost,
  BuyerDemand,
  Land,
  LandImage,
  Province,
  SiteStats,
} from "@/lib/types/database";
import {
  SEED_PUBLIC_LISTINGS,
  sortSeedListings,
} from "@/lib/seed-listings";
import { propertySqlOrder, sortPropertyResults } from "@/lib/marketplace/search-sort";
import { normalizeVerificationStatus } from "@/lib/marketplace/verification";
import {
  MAX_SEARCH_OFFSET,
  buildLocationOptions,
  collectOrderedMatches,
  propertyMatchesSearchFilters,
  propertySearchSqlClauses,
  type LocationOption,
  type PropertySearchFilters,
} from "@/lib/marketplace/search-filters";
export type { PropertySort } from "@/lib/marketplace/search-sort";
export type { LocationOption, PropertySearchFilters } from "@/lib/marketplace/search-filters";

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function stringOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  // Neon returns timestamptz as Date; String(date) is locale-formatted and not reliably parseable in browsers.
  return value instanceof Date ? value.toISOString() : String(value);
}

function normalizeProvince(value: unknown): Province | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  return {
    id: String(row.id ?? ""),
    name_th: String(row.name_th ?? ""),
    name_en: String(row.name_en ?? ""),
    slug: String(row.slug ?? ""),
    region: stringOrNull(row.region),
    lat: numberOrNull(row.lat),
    lng: numberOrNull(row.lng),
  };
}

function normalizeImage(value: unknown): LandImage {
  const row = value as Record<string, unknown>;
  return {
    id: String(row.id ?? ""),
    land_id: String(row.land_id ?? ""),
    storage_key: String(row.storage_key ?? ""),
    url_or_cdn_path: String(row.url_or_cdn_path ?? ""),
    width: numberOrNull(row.width),
    height: numberOrNull(row.height),
    alt_th: stringOrNull(row.alt_th),
    sort_order: numberOrNull(row.sort_order) ?? 0,
    is_cover: Boolean(row.is_cover),
    created_at: stringOrNull(row.created_at) ?? "",
  };
}

const LEGACY_LAND_CATEGORIES: readonly string[] = ["industrial", "eec", "logistics", "data_center", "investment"];

function normalizeLand(value: unknown): Land {
  const row = value as Record<string, unknown>;
  const images = Array.isArray(row.images) ? row.images.map(normalizeImage) : [];
  const landType = row.land_type as Land["land_type"];
  // lands_property_type_check limits property_type to the canonical set. Pre-V2 rows lack the
  // column; derive it from land_type, where legacy land categories (industrial/eec/...) are land.
  // Anything unrecognised is "other", never silently relabelled as land.
  const propertyType: Land["property_type"] = isPropertyType(row.property_type) ? row.property_type
    : typeof row.property_type === "string" && row.property_type ? "other"
    : isPropertyType(landType) ? landType
    : !landType || LEGACY_LAND_CATEGORIES.includes(landType) ? "land" : "other";

  return {
    id: String(row.id ?? ""),
    public_ref: numberOrNull(row.public_ref) ?? 0,
    title_th: String(row.title_th ?? ""),
    slug: String(row.slug ?? ""),
    province_id: String(row.province_id ?? ""),
    district: stringOrNull(row.district),
    subdistrict: stringOrNull(row.subdistrict),
    address: stringOrNull(row.address),
    land_type: landType,
    property_type: propertyType,
    transaction_type: "sale",
    size_rai: numberOrNull(row.size_rai),
    area_rai: numberOrNull(row.area_rai),
    area_ngan: numberOrNull(row.area_ngan),
    area_sqwa: numberOrNull(row.area_sqwa),
    usable_area_sqm: numberOrNull(row.usable_area_sqm),
    zoning: row.zoning == null ? null : (row.zoning as Land["zoning"]),
    frontage_m: numberOrNull(row.frontage_m),
    depth_min_m: numberOrNull(row.depth_min_m),
    depth_max_m: numberOrNull(row.depth_max_m),
    road_name: stringOrNull(row.road_name),
    road_width_m: numberOrNull(row.road_width_m),
    price_per_rai: numberOrNull(row.price_per_rai),
    total_price: numberOrNull(row.total_price),
    referral_reward_max: numberOrNull(row.referral_reward_max),
    is_eec: Boolean(row.is_eec),
    nearby_landmarks: Array.isArray(row.nearby_landmarks) ? row.nearby_landmarks.map(String) : null,
    description: stringOrNull(row.description),
    lat: numberOrNull(row.lat),
    lng: numberOrNull(row.lng),
    location_precision: row.location_precision === "exact" ? "exact" : "approx",
    status: row.status as Land["status"],
    verification_status: normalizeVerificationStatus(row.verification_status),
    is_featured: Boolean(row.is_featured),
    seo_title: stringOrNull(row.seo_title),
    seo_description: stringOrNull(row.seo_description),
    published_at: stringOrNull(row.published_at),
    created_at: stringOrNull(row.created_at) ?? "",
    updated_at: stringOrNull(row.updated_at) ?? "",
    deleted_at: stringOrNull(row.deleted_at),
    verified_at: stringOrNull(row.verified_at),
    verified_by: null,
    title_deed_on_file: row.title_deed_on_file === true,
    province: normalizeProvince(row.province),
    images,
  };
}

const LAND_SELECT = `
  select
    l.*,
    to_jsonb(p.*) as province,
    exists (
      select 1 from land_documents d where d.land_id = l.id and d.doc_type = 'title_deed'
    ) as title_deed_on_file,
    coalesce(
      jsonb_agg(to_jsonb(i.*) order by i.sort_order, i.created_at)
        filter (where i.id is not null),
      '[]'::jsonb
    ) as images
  from lands l
  join provinces p on p.id = l.province_id
  left join land_images i on i.land_id = l.id
`;

// ponytail: the data cache rejects entries over 2 MB; lower this if listings grow past ~20 KB each.
const LISTING_PAGE_SIZE = 100;

// Every public listing read derives from these pages, so one database visit warms the homepage,
// archives, detail pages, search, footer and sitemap together.
const readListingPage = publicRead("public-listings", "neon-public-listings-v3", async (offset: number) => {
  const sql = getSqlIfConfigured();
  if (!sql) return { lands: [], seedSlugsInDb: [] };
  const [rows, seedRows] = await Promise.all([
    sql.query(
      `${LAND_SELECT}
       where l.status in ('active', 'reserved', 'sold') and l.deleted_at is null
       group by l.id, p.id
       order by case when l.status = 'active' then 0 else 1 end, l.is_featured desc, l.created_at desc, l.id
       limit $1 offset $2`,
      [LISTING_PAGE_SIZE, offset],
    ),
    // Any row, including hidden ones: a seed must never stand in for a listing the database owns.
    offset === 0
      ? sql.query(`select slug from lands where slug = any($1::text[])`, [SEED_PUBLIC_LISTINGS.map((property) => property.slug)])
      : [],
  ]);
  return {
    lands: rows.map(normalizeLand).map(enrichKnownListingCoordinates),
    seedSlugsInDb: seedRows.map((row) => String((row as Record<string, unknown>).slug)),
  };
});

export async function getPublicListings({ offset = 0 }: { offset?: number } = {}): Promise<Land[]> {
  return (await readListingPage(offset)).lands;
}

/** All active, reserved and sold listings, plus which canonical seeds the database already owns. */
async function readPublicLands(): Promise<{ lands: Land[]; seedSlugsInDb: string[] }> {
  const { lands: first, seedSlugsInDb } = await readListingPage(0);
  const lands = [...first];
  for (let size = first.length, offset = LISTING_PAGE_SIZE; size === LISTING_PAGE_SIZE; offset += LISTING_PAGE_SIZE) {
    const page = await getPublicListings({ offset });
    lands.push(...page);
    size = page.length;
  }
  return { lands, seedSlugsInDb };
}

export async function getFeaturedListings(limit = 6): Promise<Land[]> {
  const safeLimit = Math.min(Math.max(limit, 1), 50);
  if (!getSqlIfConfigured()) return sortSeedListings(SEED_PUBLIC_LISTINGS.filter(land => land.is_featured)).slice(0, safeLimit);
  const { lands } = await readPublicLands();
  return sortSeedListings(lands.filter((land) => land.is_featured).slice(0, safeLimit));
}

export async function getListingByRef(publicRef: number): Promise<Land | null> {
  if (!getSqlIfConfigured()) return null;
  return (await readPublicLands()).lands.find((land) => land.public_ref === publicRef) ?? null;
}

export async function getRelatedListings(land: Land, limit = 4): Promise<Land[]> {
  const sql = getSqlIfConfigured();
  if (!sql) return [];

  const safeLimit = Math.min(Math.max(limit, 1), 20);
  const rows = await sql.query(
    `${LAND_SELECT}
     where l.status = 'active' and l.deleted_at is null
       and l.province_id = $1 and l.land_type = $2 and l.id <> $3
     group by l.id, p.id
     order by l.is_featured desc, l.created_at desc, l.id
     limit $4`,
    [land.province_id, land.land_type, land.id, safeLimit],
  );

  return rows.map(normalizeLand);
}

// Reference data seeded by migrations, so it can outlive the listing TTL.
const readProvinces = publicRead("public-provinces", "neon-provinces-v1", async (): Promise<Province[]> => {
  const sql = getSqlIfConfigured();
  if (!sql) return [];
  const rows = await sql`select * from provinces order by name_th`;
  return rows.map(normalizeProvince).filter((row): row is Province => Boolean(row));
}, 86_400);

export async function getPersistedProvinces(): Promise<Province[]> {
  if (!getSqlIfConfigured()) throw new Error("Province database unavailable");
  return (await readProvinces()).filter((row) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id));
}

export async function getAllProvinces(): Promise<Province[]> {
  const seedProvinces = SEED_PUBLIC_LISTINGS
    .map((property) => property.province)
    .filter((province): province is Province => Boolean(province))
    .filter((province, index, provinces) => provinces.findIndex((item) => item.slug === province.slug) === index);
  if (!getSqlIfConfigured()) return seedProvinces;

  const dbProvinces = await readProvinces();
  const dbSlugs = new Set(dbProvinces.map((province) => province.slug));
  return [...dbProvinces, ...seedProvinces.filter((province) => !dbSlugs.has(province.slug))];
}

export async function getProvinceBySlug(slug: string): Promise<Province | null> {
  if (!getSqlIfConfigured()) return null;
  return (await readProvinces()).find((province) => province.slug === slug) ?? null;
}

function normalizeDemand(value: unknown): BuyerDemand {
  const row = value as Record<string, unknown>;
  return {
    id: String(row.id ?? ""),
    slug: String(row.slug ?? ""),
    province_id: stringOrNull(row.province_id),
    land_type: row.land_type == null ? null : isPropertyType(row.land_type) ? row.land_type : "other",
    size_min_rai: numberOrNull(row.size_min_rai),
    size_max_rai: numberOrNull(row.size_max_rai),
    min_usable_area_sqm: numberOrNull(row.min_usable_area_sqm),
    max_usable_area_sqm: numberOrNull(row.max_usable_area_sqm),
    intended_use: null,
    budget_note: null,
    max_price: numberOrNull(row.max_price),
    max_price_per_rai: numberOrNull(row.max_price_per_rai),
    zoning: row.zoning == null ? null : row.zoning as BuyerDemand["zoning"],
    container_access: row.container_access == null ? null : row.container_access === true,
    high_voltage: row.high_voltage == null ? null : row.high_voltage === true,
    province_names: Array.isArray(row.province_names) ? row.province_names.map(String) : [],
    published_at: stringOrNull(row.published_at) ?? "",
    status: row.status as BuyerDemand["status"],
    is_public: Boolean(row.is_public),
    seo_title: null,
    seo_description: null,
    created_at: stringOrNull(row.created_at) ?? "",
    province: normalizeProvince(row.province),
  };
}

// Explicit allowlist: never select contact data, source IDs, review notes or user free text.
const PUBLIC_DEMAND_SELECT = `select d.id,d.slug,d.province_id,d.land_type,d.size_min_rai,d.size_max_rai,
  (select (l.details->>'min_usable_area_sqm')::numeric from buyer_requirements r join leads l on l.id = r.lead_id
    where r.id = d.buyer_requirement_id and r.status = 'published' and r.consent_pdpa and r.consent_public and l.consent_pdpa and l.consent_at is not null) as min_usable_area_sqm,
  (select (l.details->>'max_usable_area_sqm')::numeric from buyer_requirements r join leads l on l.id = r.lead_id
    where r.id = d.buyer_requirement_id and r.status = 'published' and r.consent_pdpa and r.consent_public and l.consent_pdpa and l.consent_at is not null) as max_usable_area_sqm,
  d.max_price,d.max_price_per_rai,d.zoning,d.container_access,d.high_voltage,
  d.status,d.is_public,d.published_at,d.created_at,
  case when p.id is null then null else jsonb_build_object(
    'id',p.id,'name_th',p.name_th,'name_en',p.name_en,'slug',p.slug,
    'region',p.region,'lat',p.lat,'lng',p.lng) end as province,
  array(select p2.name_th from provinces p2 where p2.id = any(d.province_ids) order by p2.name_th) as province_names
  from buyer_demand d left join provinces p on p.id = d.province_id`;
const PUBLIC_DEMAND_WHERE = `d.status = 'published' and d.is_public = true
  and d.buyer_requirement_id is not null and d.published_at is not null
  and d.reviewed_at is not null and d.reviewed_by = 'reviewed'
  and nullif(trim(d.slug), '') is not null`;

const DEMAND_PAGE_SIZE = 500;

const readDemandPage = publicRead("public-demands", "neon-public-demands-v1", async (offset: number): Promise<BuyerDemand[]> => {
  const sql = getSqlIfConfigured();
  if (!sql) throw new Error("Buyer demand database unavailable");
  const rows = await sql.query(
    `${PUBLIC_DEMAND_SELECT}
     where ${PUBLIC_DEMAND_WHERE}
     order by d.published_at desc,d.id
     limit $1 offset $2`,
    [DEMAND_PAGE_SIZE, offset],
  );
  return rows.map(normalizeDemand);
});

export async function getActiveDemands(limit = 20, offset = 0): Promise<BuyerDemand[]> {
  if (!getSqlIfConfigured()) throw new Error("Buyer demand database unavailable");

  const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 5000) : 20;
  const start = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  const demands: BuyerDemand[] = [];
  // Walk from the first page and stop at the end of the data, so an arbitrary ?page= never reaches the database.
  for (let pageOffset = 0; pageOffset < start + safeLimit; pageOffset += DEMAND_PAGE_SIZE) {
    const page = await readDemandPage(pageOffset);
    demands.push(...page.slice(Math.max(0, start - pageOffset), start + safeLimit - pageOffset));
    if (page.length < DEMAND_PAGE_SIZE) break;
  }
  return demands;
}

export async function getDemandBySlug(slug: string): Promise<BuyerDemand | null> {
  if (!getSqlIfConfigured()) throw new Error("Buyer demand database unavailable");
  for (let offset = 0; ; offset += DEMAND_PAGE_SIZE) {
    const page = await readDemandPage(offset);
    const demand = page.find((row) => row.slug === slug);
    if (demand) return demand;
    if (page.length < DEMAND_PAGE_SIZE) return null;
  }
}

function normalizePost(value: unknown): BlogPost {
  const row = value as Record<string, unknown>;
  const category = row.category && typeof row.category === "object"
    ? (row.category as Record<string, unknown>)
    : null;

  return {
    id: String(row.id ?? ""),
    title_th: String(row.title_th ?? ""),
    slug: String(row.slug ?? ""),
    excerpt: stringOrNull(row.excerpt),
    body: stringOrNull(row.body),
    cover_image_key: stringOrNull(row.cover_image_key),
    category_id: stringOrNull(row.category_id),
    status: row.status as BlogPost["status"],
    published_at: stringOrNull(row.published_at),
    seo_title: stringOrNull(row.seo_title),
    seo_description: stringOrNull(row.seo_description),
    created_at: stringOrNull(row.created_at) ?? "",
    updated_at: stringOrNull(row.updated_at) ?? "",
    category: category
      ? {
          id: String(category.id ?? ""),
          name_th: String(category.name_th ?? ""),
          slug: String(category.slug ?? ""),
          type: category.type as "blog" | "land",
          parent_id: stringOrNull(category.parent_id),
        }
      : undefined,
  };
}

const POST_LIST_SIZE = 100;

const readPosts = publicRead("public-posts", "neon-public-posts-v1", async (): Promise<BlogPost[]> => {
  const sql = getSqlIfConfigured();
  if (!sql) return [];
  const rows = await sql.query(
    `select b.*, case when c.id is null then null else to_jsonb(c.*) end as category
     from blog_posts b
     left join categories c on c.id = b.category_id
     where b.status = 'published'
     order by b.published_at desc nulls last
     limit $1`,
    [POST_LIST_SIZE],
  );
  return rows.map(normalizePost);
});

const readPostBySlug = publicRead("public-posts", "neon-public-post-by-slug-v1", async (slug: string): Promise<BlogPost | null> => {
  const sql = getSqlIfConfigured();
  if (!sql) return null;
  const rows = await sql.query(
    `select b.*, case when c.id is null then null else to_jsonb(c.*) end as category
     from blog_posts b
     left join categories c on c.id = b.category_id
     where b.slug = $1 and b.status = 'published'
     limit 1`,
    [slug],
  );
  return rows[0] ? normalizePost(rows[0]) : null;
});

export async function getPublishedPosts(opts?: { limit?: number }): Promise<BlogPost[]> {
  if (!getSqlIfConfigured()) return [];
  return (await readPosts()).slice(0, Math.min(Math.max(opts?.limit ?? POST_LIST_SIZE, 1), POST_LIST_SIZE));
}

export async function getPostBySlug(slug: string): Promise<BlogPost | null> {
  if (!getSqlIfConfigured()) return null;
  const posts = await readPosts();
  const listed = posts.find((post) => post.slug === slug);
  // A short list is the complete list, so an unknown slug needs no lookup of its own.
  return listed ?? (posts.length < POST_LIST_SIZE ? null : readPostBySlug(slug));
}

function enrichKnownListingCoordinates(property: Land): Land {
  const seed = SEED_PUBLIC_LISTINGS.find((item) => item.slug === property.slug);
  if (!seed) return property;
  return {
    ...property,
    lat: property.lat ?? seed.lat,
    lng: property.lng ?? seed.lng,
    location_precision: property.lat != null && property.lng != null
      ? property.location_precision
      : seed.location_precision,
  };
}

/**
 * Public search runs in memory over the cached listings, so filters and map panning do not query
 * the database. `persistedOnly` (buyer matching, straight after a write) reads the live database.
 */
export async function searchProperties(filters: PropertySearchFilters = {}, options: { persistedOnly?: boolean } = {}): Promise<Land[]> {
  const limit = Math.min(Math.max(filters.limit ?? 24, 1), 100);
  const offset = Math.min(Math.max(filters.offset ?? 0, 0), MAX_SEARCH_OFFSET);
  const candidates = options.persistedOnly
    ? await livePropertyMatches(filters, offset + limit)
    : (await publicSearchCandidates()).filter((property) => propertyMatchesSearchFilters(property, filters));
  return sortPropertyResults(candidates, filters.sort).slice(offset, offset + limit);
}

/** Cached listings plus the canonical seeds the database does not own; seeds alone during an outage. */
async function publicSearchCandidates(): Promise<Land[]> {
  if (!getSqlIfConfigured()) return SEED_PUBLIC_LISTINGS;
  try {
    const { lands, seedSlugsInDb } = await readPublicLands();
    return [...lands, ...SEED_PUBLIC_LISTINGS.filter((property) => !seedSlugsInDb.includes(property.slug))];
  } catch (error) {
    console.error("[searchProperties] database search failed; using canonical seed listings", error);
    return SEED_PUBLIC_LISTINGS;
  }
}

async function livePropertyMatches(filters: PropertySearchFilters, needed: number): Promise<Land[]> {
  const sql = getSqlIfConfigured();
  if (!sql) throw new Error("Property database unavailable");
  const seedSlugs = SEED_PUBLIC_LISTINGS.map((property) => property.slug);
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  // All predicates run in SQL (V2 columns via to_jsonb), ordered exactly like sortPropertyResults,
  // so paging candidates can never hide a match behind a fixed window.
  const where = propertySearchSqlClauses(filters, add, seedSlugs).join(" and ");
  const order = propertySqlOrder(filters.sort);
  const fetchPage = async (pageLimit: number, pageOffset: number) => {
    const rows = (await sql.query(
      `with page as (
         select l.id, row_number() over (order by ${order}) as rn
         from lands l join provinces p on p.id = l.province_id
         where ${where}
         order by ${order}
         limit ${pageLimit} offset ${pageOffset}
       )
       ${LAND_SELECT}
       join page on page.id = l.id
       group by l.id, p.id, page.rn
       order by page.rn`,
      params,
    )) as Record<string, unknown>[];
    return rows.map(normalizeLand).map(enrichKnownListingCoordinates);
  };
  // Page size covers the request plus every seed-backed row the in-memory re-check may drop.
  return collectOrderedMatches(fetchPage, (property) => propertyMatchesSearchFilters(property, filters), needed, needed + seedSlugs.length);
}

/** Province -> district -> subdistrict options taken only from public listing data. */
export async function getLocationOptions(): Promise<LocationOption[]> {
  let lands: Land[] = [];
  if (getSqlIfConfigured()) {
    try {
      lands = (await readPublicLands()).lands.filter((land) => land.status !== "reserved");
    } catch (error) {
      console.error("[getLocationOptions] database lookup failed; using seed locations", error);
    }
  }
  return buildLocationOptions([...lands, ...SEED_PUBLIC_LISTINGS].map((property) => ({
    province_slug: property.province?.slug,
    province_name: property.province?.name_th,
    district: property.district,
    subdistrict: property.subdistrict,
  })));
}

export async function getListingBySlug(slug: string): Promise<Land | null> {
  const seed = SEED_PUBLIC_LISTINGS.find((property) => property.slug === slug) ?? null;
  if (!getSqlIfConfigured()) return seed;

  try {
    const { lands, seedSlugsInDb } = await readPublicLands();
    const property = lands.find((land) => land.slug === slug);
    if (!property) return seedSlugsInDb.includes(slug) ? null : seed;
    if (property.status !== "active" && property.status !== "sold") return null;
    if (!seed) return property;
    return {
      ...property,
      images: property.images?.length ? property.images : seed.images,
      province: property.province ?? seed.province,
    };
  } catch (error) {
    console.error("[getListingBySlug] database lookup failed; using canonical seed listing", error);
    return seed;
  }
}

export async function getLatestListings(limit = 6): Promise<Land[]> {
  return searchProperties({ limit: Math.min(Math.max(limit, 1), 24) });
}

export async function getSiteStats(): Promise<SiteStats> {
  const sql = getSqlIfConfigured();
  if (!sql) {
    return { total_partners: 0, total_listings: 0, total_deals: 0, total_payout_mb: 0 };
  }

  try {
    const rows = await sql`select total_partners, total_listings, total_deals, total_payout_mb from site_stats where id = 1 limit 1`;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      return { total_partners: 0, total_listings: 0, total_deals: 0, total_payout_mb: 0 };
    }
    return {
      total_partners: numberOrNull(row.total_partners) ?? 0,
      total_listings: numberOrNull(row.total_listings) ?? 0,
      total_deals: numberOrNull(row.total_deals) ?? 0,
      total_payout_mb: numberOrNull(row.total_payout_mb) ?? 0,
    };
  } catch {
    return { total_partners: 0, total_listings: 0, total_deals: 0, total_payout_mb: 0 };
  }
}
