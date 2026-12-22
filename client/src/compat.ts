// Fills in the one platform function the client uses that phones still in use lack. main.ts imports this file first,
// so it runs before any other module. The oldest supported browsers are Safari 16.4, Chrome 109 and Firefox 115:
// tsconfig.browser.json checks src/ against ES2022 alone (tsconfig.json also loads Bun's types, which declare newer
// APIs), so a newer JavaScript API is a type error until it is added here.

/** A promise with its settling functions; the shape Bun's types give Promise.withResolvers too. */
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value?: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

declare global {
  interface PromiseConstructor {
    /** Safari 17.4, Chrome 119, Firefox 121. Without it the page stayed blank on older phones. */
    withResolvers<T>(): Deferred<T>;
  }
}

if (typeof Promise.withResolvers !== "function") {
  Promise.withResolvers = <T>(): Deferred<T> => {
    let resolve!: Deferred<T>["resolve"];
    let reject!: Deferred<T>["reject"];
    const promise = new Promise<T>((res, rej) => {
      resolve = res as Deferred<T>["resolve"];
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

export {};
