// const prisma = require("../db")

const prisma = require("../db");

async function deleteProfile(id, db = prisma) {
  await db.hashtagCollection.deleteMany({
    where: { profileId: id },
  });

  await db.hashtagComment.updateMany({
    where: { profileId: id },
    data: { profileId: null },
  });

  await db.hashtagStory.deleteMany({
    where: { profileId: id },
  });

  await db.userStoryLike.deleteMany({
    where: { profileId: id },
  });

  await db.userStoryHistory.deleteMany({
    where: { profileId: id },
  });

  await db.roleToCollection.deleteMany({
    where: { profileId: id },
  });

  await db.roleToStory.deleteMany({
    where: { profileId: id },
  });

  await db.comment.updateMany({
    where: { profileId: id },
    data: { profileId: null },
  });

  await db.userCollectionHistory.deleteMany({
    where: { profileId: id },
  });

  await db.profileToCollection.deleteMany({
    where: { profileId: id },
  });

  await db.collectionToCollection.deleteMany({
    where: { profileId: id },
  });

  await db.storyToCollection.deleteMany({
    where: { profileId: id },
  });

  await db.follow.deleteMany({
    where: {
      OR: [
        { followerId: id },
        { followingId: id },
      ],
    },
  });

  await db.collection.deleteMany({
    where: { profileId: id },
  });

  await db.story.deleteMany({
    where: { authorId: id },
  });

  return;
}

module.exports = deleteProfile;

