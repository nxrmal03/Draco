import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";

export function proxy(req: NextRequest) {
  const configured = process.env.DRACO_INTERNAL_SECRET ?? "";
  const received = req.headers.get("x-draco-internal") ?? "";

  // Fail closed: no secret configured means every request is rejected
  if (!configured) {
    return new NextResponse("Forbidden", {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    });
  }

  // timingSafeEqual requires identical byte lengths
  const a = Buffer.from(configured);
  const b = Buffer.from(received);
  const match =
    a.byteLength === b.byteLength && timingSafeEqual(a, b);

  if (!match) {
    return new NextResponse("Forbidden", {
      status: 403,
      headers: { "Cache-Control": "no-store" },
    });
  }

  const response = NextResponse.next();
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = {
  matcher: [
    // Protect the root and all routes except Next.js internals and static assets.
    // Two patterns needed: one for root (/), one for paths with segments after it.
    "/",
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
