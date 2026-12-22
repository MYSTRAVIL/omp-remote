/**
 * A module loaded the first time something reads it: undefined until it is
 * here, then the module, and the reader (a `$derived`, an effect, a template)
 * runs again. A load that failed (offline, or a deploy replaced the file) is
 * tried again on the next read.
 */
export function lazy<T>(load: () => Promise<T>): () => T | undefined {
  let module = $state.raw<T | undefined>();
  let loading = false;
  return () => {
    if (module === undefined && !loading) {
      loading = true;
      load().then(
        (loaded) => {
          module = loaded;
        },
        () => {
          loading = false;
        },
      );
    }
    return module;
  };
}
