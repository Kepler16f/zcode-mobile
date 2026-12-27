import { Buffer } from "./buffer.mjs";

// 保留上游 tar 解析器和解压上限。按块读取，提前退出时立即取消底层流。
async function* transform(parts, codec) {
  const reader = new Blob(parts).stream().pipeThrough(codec).getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield Buffer.from(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function collect(input, codec, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of transform([input], codec)) {
    size += chunk.length;
    if (size > limit) throw new Error("同步归档解压后超过大小上限");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function gzip(input, callback) {
  collect(input, new CompressionStream("gzip"), Infinity).then(data => callback(null, data), callback);
}

export function gunzip(input, options, callback) {
  if (typeof options === "function") {
    callback = options;
    options = {};
  }
  collect(input, new DecompressionStream("gzip"), options.maxOutputLength ?? Infinity)
    .then(data => callback(null, data), callback);
}

export function createGunzip() {
  let iterator;
  return {
    start(parts) {
      iterator = transform(parts, new DecompressionStream("gzip"));
      return iterator;
    },
    destroy() {
      void iterator?.return().catch(() => {});
    },
  };
}

export const Readable = {
  from(parts) {
    return {
      pipe: stream => stream.start(parts),
      destroy: () => { parts = []; },
    };
  },
};
