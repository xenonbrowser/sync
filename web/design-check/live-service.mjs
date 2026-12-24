// A synthetic live side of the managed account service: enough of the
// subscription protocol convex/browser speaks for the portal's few functions.

/** Unsigned 64-bit little-endian in base64, how the protocol writes a time. */
const time = (n) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(n));
  return bytes.toString("base64");
};

/** One connection. `answer(name, args)` gives a function's reply; arguments and
 * replies are in Convex's JSON form, where bytes are `{ $bytes: base64 }`.
 * `receive` takes the page's messages and `refresh` sends what changed. */
export function liveConnection(answer, send) {
  const queries = new Map();
  let clock = 0;
  let version = { querySet: 0, identity: 0, ts: time(0) };
  const advance = (change, ids) => {
    const startVersion = version;
    version = { ...version, ...change, ts: time(++clock) };
    const modifications = ids.map((queryId) => {
      const { udfPath, args } = queries.get(queryId);
      return { type: "QueryUpdated", queryId, value: answer(udfPath, args[0]), logLines: [], journal: null };
    });
    send(JSON.stringify({ type: "Transition", startVersion, endVersion: version, modifications }));
  };
  const refresh = () => advance({}, [...queries.keys()]);
  return {
    refresh,
    receive(text) {
      const message = JSON.parse(text);
      if (message.type === "Authenticate") advance({ identity: message.baseVersion + 1 }, []);
      if (message.type === "ModifyQuerySet") {
        const added = [];
        for (const { type, queryId, ...query } of message.modifications) {
          if (type !== "Add") {
            queries.delete(queryId);
            continue;
          }
          added.push(queryId);
          queries.set(queryId, query);
        }
        advance({ querySet: message.newVersion }, added);
      }
      if (message.type === "Mutation") {
        const result = answer(message.udfPath, message.args[0]);
        const { requestId } = message;
        send(
          JSON.stringify({ type: "MutationResponse", requestId, success: true, result, ts: time(clock), logLines: [] }),
        );
        refresh();
      }
    },
  };
}
