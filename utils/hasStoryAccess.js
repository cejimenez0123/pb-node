const prisma = require("../db");

async function hasStoryAccess(story, profileId) {
  const isAuthor = story.authorId === profileId;

  if (!profileId) {
    return {
      canView: !story.isPrivate,
      canRequest: false,
      status: story.isPrivate ? "restricted" : "public",
      role: null,
    };
  }

  // RoleToStory has a unique profileId + storyId pair.
  const userRole = await prisma.roleToStory.findUnique({
    where: {
      profileId_storyId: {
        profileId,
        storyId: story.id,
      },
    },
    select: {
      id: true,
      role: true,
      approved: true,
    },
  });

  const canView =
    isAuthor ||
    !story.isPrivate ||
    userRole?.approved === true;

  return {
    canView,
    canRequest: !canView && !userRole,
    status: canView
      ? isAuthor
        ? "owner"
        : userRole?.approved
          ? "approved"
          : "public"
      : userRole
        ? "pending"
        : "restricted",
    role: userRole?.role ?? null,
  };
}
module.exports = hasStoryAccess