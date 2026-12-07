import { NextRequest, NextResponse } from "next/server";
import { createHash, timingSafeEqual } from "node:crypto";

export function proxy(req: NextRequest) {
  const password = process.env.DASHBOARD_PASSWORD;
  const expected =
    "Basic " + Buffer.from("nirmal:" + password).toString("base64");
  const digest = (s: string) => createHash("sha256").update(s).digest();
  if (
    !password ||
    !timingSafeEqual(
      digest(expected),
      digest(req.headers.get("authorization") || ""),
    )
  ) {
    return new NextResponse("Sign in to Swing Trading Screener", {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Basic realm="Swing Trading Screener"',
        "Cache-Control": "no-store",
      },
    });
  }
  const response = NextResponse.next();
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
