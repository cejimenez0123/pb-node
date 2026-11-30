const prisma = require("../db");

async function getCollectionById(id) {
  // Fetch the collection with all relations
  
  const collection = await prisma.collection.findFirst({
    where: { id },
    include: {
    
storyIdList: {
  select: {
    id: true,
    storyId: true,
    collectionId: true,
    profileId: true,
    story: {
      include: {
        author: true
      }
    }
  }
}
,
      parentCollections: {
        include: {
          parentCollection: {
            select: { id: true, roles: true },
          },
        },
      },
      location:true,
      childCollections: {
        include: {
          parentCollection: true,
          childCollection: {
            include: {
              storyIdList: {
                include: {
                  story: { include: { author: true } },
                },
              },
            },
          },
        },
      },
      roles: {
        include: { profile: true },
      },
      profile: true,
    },
  });

  if (!collection) return null;

  // ✅ Filter out entries with missing story
  const orphanedEntries = collection.storyIdList.filter((s) => !s.story);

  // ✅ Delete them from the database
  if (orphanedEntries.length > 0) {
  //   const orphanIds = orphanedEntries.map((entry) => entry.id);
  //  await prisma.story.deleteMany({where:{id:{in:orphanIds}}})
   const orphanIds = orphanedEntries.map((entry) => entry.id);

await prisma.storyToCollection.deleteMany({
  where: {
    id: { in: orphanIds },
  },
});
    // Remove them from the local object as well
    collection.storyIdList = collection.storyIdList.filter((s) => s.story);
  }

  return collection;
}
module.exports = getCollectionById