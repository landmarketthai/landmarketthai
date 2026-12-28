import { NextRequest, NextResponse } from "next/server";
import { searchProperties } from "@/lib/neon/queries";
import { MAX_SEARCH_OFFSET, parsePropertySearchParams } from "@/lib/marketplace/search-filters";

export async function GET(request: NextRequest) {
  const filters = parsePropertySearchParams(request.nextUrl.searchParams);
  if ((filters.offset ?? 0) > MAX_SEARCH_OFFSET) {
    return NextResponse.json({ error: `offset must be <= ${MAX_SEARCH_OFFSET}` }, { status: 400 });
  }
  try {
    const properties = await searchProperties(filters);
    return NextResponse.json(
      { properties },
      // Results come from the tagged data cache; a CDN copy would outlive a listing being hidden.
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("Property search error:", error);
    return NextResponse.json({ error: "Search unavailable" }, { status: 500 });
  }
}
