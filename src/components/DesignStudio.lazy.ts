import { lazy } from 'react';

/**
 * The ONE lazy binding for Design Studio. Any new call site must use it.
 *
 * It is not the page's own code that makes this worth splitting — it is what
 * the page reaches, and most people open it far less often than the chat. (The
 * two biggest packages it pulled in, `lucide` and `opentype.js`, went with the
 * Icon and Logo tabs on 26 Dec 2026.)
 *
 * Mirrors the extension, where the identical split took 1,031KB off its bundle.
 * Kept in its own file for the same reason as DocumentationPage.lazy.ts: a
 * module reachable BOTH statically and dynamically stays in the entry, so one
 * stray `import { DesignStudio }` anywhere silently undoes this.
 */
export const DesignStudioLazy = lazy(() =>
  import('./DesignStudio').then((m) => ({ default: m.DesignStudio })),
);
