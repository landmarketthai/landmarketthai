/**
 * True only when a get-session call cannot carry a session: the SDK forwards nothing but
 * __Secure-neon-auth* cookies and Authorization, so without either Neon Auth can only answer null.
 * Any such cookie (session token or OAuth challenge) or query parameter goes to the SDK untouched.
 */
export function isAnonymousSessionRequest(request: Request, path: string[]): boolean {
  return path.join("/") === "get-session"
    && !new URL(request.url).search
    && !request.headers.has("authorization")
    && !(request.headers.get("cookie") ?? "").includes("__Secure-neon-auth");
}
