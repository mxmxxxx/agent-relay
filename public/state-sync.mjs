// Full snapshots and individual mutation responses travel over different connections.
export function createStateOrder() {
  let current = null, minimumSnapshot = -1, lastSnapshot = -1;
  const retired = new Set();

  return {
    snapshot({instanceId, revision}) {
      if (typeof instanceId !== 'string' || !Number.isSafeInteger(revision)) return current === null;
      if (retired.has(instanceId)) return false;
      if (current !== instanceId) {
        if (current !== null) retired.add(current);
        current = instanceId;
        minimumSnapshot = lastSnapshot = -1;
      }
      if (revision < minimumSnapshot) return false;
      minimumSnapshot = lastSnapshot = revision;
      return true;
    },
    mutation({instanceId, revision}) {
      if (typeof instanceId !== 'string' || !Number.isSafeInteger(revision)) return current === null;
      if (current === null) current = instanceId;
      if (current !== instanceId || revision < lastSnapshot) return false;
      // A later mutation to another job does not supersede this job's response.
      minimumSnapshot = Math.max(minimumSnapshot, revision);
      return true;
    },
  };
}
