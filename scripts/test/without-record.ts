// For `bun --preload` in a test: the launch commands of this process see a checkout without the record of the deploy, as it was
// before the launch. The code that reads the record is the real one; only the path leads nowhere.
import { readFileSync } from "node:fs";

const RECORD = '"deployments/8453.json"';
Bun.plugin({
  name: "without-record",
  setup(build) {
    build.onLoad({ filter: /scripts[\\/]launch[\\/]files\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      if (!source.includes(RECORD)) throw new Error(`${path} names the record in another way`);
      return { contents: source.replace(RECORD, '"deployments/none.json"'), loader: "ts" };
    });
  },
});
