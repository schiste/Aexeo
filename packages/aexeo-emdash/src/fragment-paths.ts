// Private to fragment evaluation and the adapter. Keep the public options
// and the captured CMS object free of cache fields.
export const fragmentPaths = Symbol("fragmentPaths");

export interface FragmentPaths {
  // undefined until the first nonempty field, null after a failed full walk.
  index?: WeakMap<object, Array<string | number>> | null;
}
