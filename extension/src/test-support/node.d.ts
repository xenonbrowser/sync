// The one part of Node a test helper needs. The extension's own code must not
// see Node's globals, so its types are not loaded.
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
  }
}
