import {fileURLToPath} from "node:url";
import path from 'node:path';
const alias = {'zod/compile': path.resolve('src/compile.ts')};
for (const key of ['v4/core', 'v4', 'v3', 'mini', 'locales', '']) {
  alias[key ? 'zod/' + key : 'zod'] = path.resolve('src', key, 'index.ts');
}
alias.esbuild = fileURLToPath(import.meta.resolve("esbuild"));
export default {
  resolve: { alias },
  test: {
    include: ['src/v4/**/*.test.ts'],
    exclude: [
      'src/v4/classic/tests/{redos,file,to-json-schema}.test.ts',
    ],
    maxWorkers: 3
  }
};
