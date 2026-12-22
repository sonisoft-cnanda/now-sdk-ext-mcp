export function credentialStoreMode(): "sdk" | "sn-credstore" {
  const disabled = process.env.SN_CRED_STORE_DISABLE?.toLowerCase();
  return disabled && disabled !== "0" && disabled !== "false" ? "sdk" : "sn-credstore";
}
