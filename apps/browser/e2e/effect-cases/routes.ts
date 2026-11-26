/** The Bedrock route with the mock as its base URL and AWS signing skipped. */
export const BEDROCK_UNSIGNED =
  "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nCLAUDE_CODE_SKIP_BEDROCK_AUTH=1\nCLAUDE_CODE_MAX_RETRIES=0";

/** The Bedrock route with the mock as its base URL, requests signed with made-up keys, and the page's own model variables emptied so the CLI picks the route's default models. */
export const BEDROCK_SIGNED =
  "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nAWS_ACCESS_KEY_ID=AKIDMOCK\nAWS_SECRET_ACCESS_KEY=mock-secret-access-key\nCLAUDE_CODE_MAX_RETRIES=0\nANTHROPIC_MODEL=\nANTHROPIC_SMALL_FAST_MODEL=";

/** The Bedrock route with the mock as its base URL and its keys read from a credential process, which an AWS config file under the working directory names. */
export const BEDROCK_PROCESS =
  "CLAUDE_CODE_USE_BEDROCK=1\nANTHROPIC_BEDROCK_BASE_URL={mock}\nAWS_REGION=us-east-1\nAWS_CONFIG_FILE=/work/aws-config\nCLAUDE_CODE_MAX_RETRIES=0";

/** The refusal the Bedrock route answers for a model the account cannot use. */
export const ACCESS_DENIED = {
  status: 403,
  error: {
    type: "access_denied_exception",
    message: "You don't have access to the model with the specified model ID.",
  },
} as const;
