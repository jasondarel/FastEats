import crypto from "node:crypto";

const verifyHs256Jwt = (token, secret) => {
  if (!token || !secret) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();

  let providedSig;
  try {
    providedSig = Buffer.from(signatureB64, "base64url");
  } catch {
    return null;
  }

  if (
    providedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    return null;
  }

  try {
    const payloadJson = Buffer.from(payloadB64, "base64url").toString("utf8");
    const payload = JSON.parse(payloadJson);
    if (
      typeof payload.exp === "number" &&
      payload.exp * 1000 <= Date.now()
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
};

/**
 * Determine the caller's role and whether restaurant browsing tools are allowed.
 * Sellers (restaurant owners) are restricted from browsing other restaurants;
 * guests (non-logged-in) and buyers are allowed.
 */
export const resolveCallerContext = ({ authHeader = "", systemOverlays = "" } = {}) => {
  const token =
    typeof authHeader === "string" && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";

  const decoded = verifyHs256Jwt(token, process.env.JWT_SECRET);
  const verifiedRole = typeof decoded?.role === "string" ? decoded.role.toLowerCase() : null;

  // Allow client role hint only to restrict (seller), never to override a verified JWT.
  const overlayIndicatesSeller =
    !verifiedRole && /\bUser role:\s*seller\b/i.test(systemOverlays || "");

  const isSeller = verifiedRole === "seller" || overlayIndicatesSeller;
  const isGuest = !verifiedRole && !isSeller;

  return {
    role: verifiedRole || (isSeller ? "seller" : "guest"),
    userId: decoded?.userId ?? null,
    isSeller,
    isGuest,
    canBrowseRestaurants: !isSeller,
  };
};
