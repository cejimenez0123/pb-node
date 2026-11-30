const hasCollectionAccess = (collection) => {
  if (!collection) return false;

  if (profileId && collection.profileId === profileId) {
    return true;
  }

  if (
    profileId &&
    collection.roles?.some(
      (entry) => entry.profileId === profileId
    )
  ) {
    return true;
  }

  return collection.isPrivate !== true;
};
module.exports = hasCollectionAccess