import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

/**
 * Baileys auth state stored in MongoDB.
 * One document per key: { _id: "creds" } or { _id: "<category>-<id>" }.
 * Buffers are serialized with BufferJSON so they survive the round trip.
 */
export async function useMongoAuthState(collection) {
  const write = (id, data) =>
    collection.replaceOne(
      { _id: id },
      { _id: id, value: JSON.stringify(data, BufferJSON.replacer) },
      { upsert: true }
    );

  const read = async (id) => {
    const doc = await collection.findOne({ _id: id });
    return doc ? JSON.parse(doc.value, BufferJSON.reviver) : null;
  };

  const creds = (await read('creds')) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await read(`${type}-${id}`);
              if (type === 'app-state-sync-key' && value) {
                value = proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const ops = [];
          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const _id = `${category}-${id}`;
              ops.push(
                value
                  ? {
                      replaceOne: {
                        filter: { _id },
                        replacement: { _id, value: JSON.stringify(value, BufferJSON.replacer) },
                        upsert: true,
                      },
                    }
                  : { deleteOne: { filter: { _id } } }
              );
            }
          }
          if (ops.length) await collection.bulkWrite(ops, { ordered: false });
        },
      },
    },
    saveCreds: () => write('creds', creds),
  };
}