const prisma = require("../db");

async function associateDeviceToken({
  token,
  platform,
  userId,
  profileId = null,
}) {
  const cleanToken =
    typeof token === "string" ? token.trim() : "";

  if (!cleanToken || !userId) {
    return false;
  }

  try {
    const cleanPlatform = ["ios", "android"].includes(platform)
      ? platform
      : undefined;

    const existing = await prisma.deviceToken.findUnique({
      where: { token: cleanToken },
    });

    // Create a new device association.
    if (!existing) {
      await prisma.deviceToken.create({
        data: {
          token: cleanToken,
          userId,
          ...(profileId ? { profileId } : {}),
          ...(cleanPlatform ? { platform: cleanPlatform } : {}),
        },
      });

      return true;
    }

    // Never take a token from another user.
    if (existing.userId && existing.userId !== userId) {
      console.warn("[PUSH] Token already belongs to another user.");
      return false;
    }

    // Associate an unclaimed token or update this user's token.
    await prisma.deviceToken.updateMany({
      where: {
        token: cleanToken,
        OR: [
          { userId: null },
          { userId },
        ],
      },
      data: {
        userId,
        ...(profileId ? { profileId } : {}),
        ...(cleanPlatform ? { platform: cleanPlatform } : {}),
      },
    });

    return true;
  } catch (error) {
    console.error("[PUSH] Device association failed:", error);
    return false;
  }
}
module.exports = associateDeviceToken