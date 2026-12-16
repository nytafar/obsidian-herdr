/**
 * The plugin's entry: it picks the half that runs on this platform and
 * exports that half's plugin class (ADR-0012).
 *
 * Obsidian mobile has no Node, so the desktop half, which starts processes and
 * opens sockets, must never be evaluated there; and the mobile half has no
 * business on desktop. The community store ships one `main.js`, so the two
 * halves cannot be separate files. They are separated inside the bundle
 * instead: esbuild wraps a module reached through `require()` in a function
 * that runs on the first call, together with everything only it imports. The
 * choice below is therefore the only top-level code that runs on both
 * platforms, and it may import nothing but `obsidian` and `./obsidianNode`.
 * That module installs where Node's built-ins come from (`./nodeOnDemand.ts`)
 * before either half loads, and itself loads none of them until one is used.
 *
 * `require` and not `import()`: Obsidian reads the plugin class from this
 * module's exports synchronously, and a dynamic import would resolve too late.
 *
 * `tests/bundle.test.ts` loads the built bundle as mobile under a `require`
 * that throws on everything but `obsidian`, which is what keeps this true.
 */
import { Platform, type Plugin } from 'obsidian';
import './obsidianNode';

type PluginClass = new (...args: ConstructorParameters<typeof Plugin>) => Plugin;

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the lazy, synchronous choice described above
const half = (Platform.isMobile ? require('./mobile/plugin') : require('./main')) as { default: PluginClass };

export default half.default;
