/**
 * Runtime APIs from newer Safari releases, so the app also runs on the
 * older WebKit of Intel Macs (macOS 12–14 ship Safari 15–17). Imported
 * first in main.tsx, before anything that may call these at module scope
 * (pdfjs-dist v6 needs Promise.withResolvers, Safari 18+).
 */

// Promise.withResolvers: Safari 18+.
if (typeof (Promise as { withResolvers?: unknown }).withResolvers !== "function") {
  Object.defineProperty(Promise, "withResolvers", {
    value: function withResolvers<T>() {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    },
    configurable: true,
    writable: true,
  });
}

// structuredClone: Safari 15.4+. A JSON round-trip covers the plain data
// that gets cloned here; functions and cycles do not appear in these paths.
if (typeof (globalThis as { structuredClone?: unknown }).structuredClone !== "function") {
  Object.defineProperty(globalThis, "structuredClone", {
    value: function structuredClonePolyfill<T>(value: T): T {
      return JSON.parse(JSON.stringify(value)) as T;
    },
    configurable: true,
    writable: true,
  });
}

// Array.prototype.at: Safari 15.4+.
if (typeof (Array.prototype as { at?: unknown }).at !== "function") {
  Object.defineProperty(Array.prototype, "at", {
    value: function at(this: unknown[], index: number) {
      const n = this.length;
      const k = index >= 0 ? index : n + index;
      return k >= 0 && k < n ? this[k] : undefined;
    },
    configurable: true,
    writable: true,
  });
}

// Array.prototype.findLast / findLastIndex: Safari 15.4+.
if (typeof (Array.prototype as { findLast?: unknown }).findLast !== "function") {
  Object.defineProperty(Array.prototype, "findLast", {
    value: function findLast<T>(
      this: T[],
      predicate: (value: T, index: number, array: T[]) => unknown,
      thisArg?: unknown,
    ): T | undefined {
      for (let i = this.length - 1; i >= 0; i--) {
        if (i in this && predicate.call(thisArg, this[i]!, i, this)) return this[i];
      }
      return undefined;
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(Array.prototype, "findLastIndex", {
    value: function findLastIndex<T>(
      this: T[],
      predicate: (value: T, index: number, array: T[]) => unknown,
      thisArg?: unknown,
    ): number {
      for (let i = this.length - 1; i >= 0; i--) {
        if (i in this && predicate.call(thisArg, this[i]!, i, this)) return i;
      }
      return -1;
    },
    configurable: true,
    writable: true,
  });
}

// Object.hasOwn: Safari 15.4+.
if (typeof (Object as { hasOwn?: unknown }).hasOwn !== "function") {
  Object.defineProperty(Object, "hasOwn", {
    value: function hasOwn(obj: object, key: PropertyKey): boolean {
      return Object.prototype.hasOwnProperty.call(obj, key);
    },
    configurable: true,
    writable: true,
  });
}
