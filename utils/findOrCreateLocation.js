const { mod } = require("firebase/firestore/pipelines");

async function findOrCreateLocation({latitude, longitude,city=""}) {
  // 1. Try to find existing location
 
  let locale = await prisma.location.findFirst({
     where: {
          location_coords: {
            latitude: latitude,
            longitude: longitude,
          },
     }}
  );

  // 2. If not found, try to create it
  if (!locale) {
    try {
      locale = await prisma.location.create({
        data: { latitude, longitude,city },
      });
    
    } catch (err) {
      // 3. Handle race condition (unique constraint)
      if (err.code === "P2002") {
        locale = await prisma.location.findFirst({
     where: {
          location_coords: {
            latitude: latitude,
            longitude: longitude,
          },
        },
        });
        if (!locale) {
          throw new Error(
            "Failed to fetch location after P2002 – this should never happen"
          );
        }
      } else {
        throw err;
      }
    }
  }

  return locale;
}
module.exports = findOrCreateLocation;