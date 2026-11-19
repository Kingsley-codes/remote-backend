import type { Request, Response } from "express";
import { google } from "googleapis";
import crypto from "node:crypto";
import User from "../models/userModel.js";
import { setIdentityCookie, signIdentityToken } from "../services/tokenService.js";
import { writeActorAuditSafely } from "../services/auditService.js";
import { logError } from "../utils/logger.js";

// The cooperative exchanges its authorization code on its own backend. This
// endpoint independently verifies Google's signed identity before creating a
// normal Remote Agric user/session. No client-supplied user IDs are trusted.
export const googleTokenLogin = async (req: Request, res: Response) => {
  const audiences = [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_COOPERATIVE_CLIENT_ID]
    .filter((value): value is string => Boolean(value));
  if (!audiences.length) return res.status(503).json({ message: "Google sign in is unavailable" });
  const idToken: unknown = req.body.idToken;
  if (typeof idToken !== "string" || idToken.length > 8192) {
    return res.status(400).json({ message: "Invalid Google credential" });
  }
  let profile;
  try {
    const client = new google.auth.OAuth2({ transporterOptions: { timeout: 10000 } });
    const ticket = await client.verifyIdToken({ idToken, audience: audiences });
    profile = ticket.getPayload();
    if (!profile?.sub || !profile.email || !profile.email_verified) throw new Error("Invalid identity");
  } catch {
    return res.status(401).json({ message: "Invalid Google credential" });
  }

  try {
    const email = profile.email!.trim().toLowerCase();
    let user = await User.findOne({ googleId: profile.sub });
    if (!user) {
      user = await User.findOne({ email });
      if (user) {
        // Google is authoritative for Gmail and verified Workspace domains.
        // Third-party Google email addresses must already be explicitly linked.
        const authoritative = email.endsWith("@gmail.com") || Boolean(profile.hd);
        if (!authoritative || !user.isVerified || (user.googleId && user.googleId !== profile.sub) || user.status !== "active") {
          return res.status(403).json({ message: "Sign in with your password to access this account" });
        }
        user = await User.findOneAndUpdate(
          { _id: user._id, status: "active", $or: [{ googleId: { $exists: false } }, { googleId: profile.sub }] },
          { $set: { googleId: profile.sub, "oauthProviders.google": profile.sub } },
          { new: true },
        );
      } else {
        // Upsert by email relies on the existing unique email index, preventing
        // duplicate identities when signup requests arrive concurrently.
        user = await User.findOneAndUpdate(
          { email },
          { $setOnInsert: {
            firstName: profile.given_name || profile.name || "Remote",
            lastName: profile.family_name || "Farmer", email,
            googleId: profile.sub, oauthProviders: { google: profile.sub },
            farmerID: `RAU-${crypto.randomBytes(8).toString("hex").toUpperCase()}`,
            isVerified: true, status: "active", sessionVersion: 0,
            hasActiveInvestment: false,
            ...(profile.picture ? { profilePhoto: { publicId: "", url: profile.picture } } : {}),
          } },
          { upsert: true, new: true, runValidators: true },
        );
      }
    }
    if (!user || user.status !== "active" || user.googleId !== profile.sub || !user.isVerified) {
      return res.status(403).json({ message: "Account access is unavailable" });
    }
    const token = signIdentityToken(user._id.toString(), "user", user.sessionVersion ?? 0);
    setIdentityCookie(res, "user", token);
    req.user = user._id;
    await writeActorAuditSafely(req, { action: "LOGIN", entityType: "USER", entityId: user.id, details: "Cooperative Google login" });
    return res.status(200).json({ status: "success", data: { user: {
      _id: user._id, email: user.email, firstName: user.firstName, lastName: user.lastName,
      farmerID: user.farmerID, status: user.status, isVerified: user.isVerified,
    } } });
  } catch (error) {
    logError("auth.cooperative_google_failed", error);
    return res.status(503).json({ message: "Google sign in is temporarily unavailable" });
  }
};
