import { RuleConfigSeverity, type UserConfig } from "@commitlint/types";
import { commitTypes } from "./release.config.ts";

/** The longest a commit's header or a body line may be. */
const MAX_LINE = 100;

const config: UserConfig = {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "type-enum": [RuleConfigSeverity.Error, "always", commitTypes.map(({ type }) => type)],
    "header-max-length": [RuleConfigSeverity.Error, "always", MAX_LINE],
    "body-max-line-length": [RuleConfigSeverity.Error, "always", MAX_LINE],
  },
};

export default config;
