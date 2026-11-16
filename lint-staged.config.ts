import type { Configuration } from "lint-staged";

const config: Configuration = {
  "*.{ts,tsx,mts,json,md}": "eslint --fix --max-warnings 0 --no-warn-ignored",
  "*.{ts,tsx,mts,json,md,yml,yaml}": "prettier --write",
};

export default config;
