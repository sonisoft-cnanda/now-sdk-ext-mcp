import { z } from "zod";

export const INSTANCE_ALIAS_DESCRIPTION =
  "ServiceNow auth alias (e.g. dev), default SN_AUTH_ALIAS. Use get_auth_status to find aliases.";

export const readInstanceParam = z.string().optional().describe(INSTANCE_ALIAS_DESCRIPTION);
