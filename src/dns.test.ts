import { describe, expect, it } from "vitest";
import { parseZoneFile } from "./dns.js";

const zone = `v1-rsa-20261210._domainkey.example.com. IN TXT (
    "v=DKIM1; k=rsa; h=sha256; p=MIIBIjAN"
    "BgkqhkiG9w0BAQEF"
)
_25._tcp.mx.example.com. IN TLSA 3 1 1 daf8b855
example.com. IN MX 10 mx.example.com.
example.com. IN TXT "v=spf1 mx -all"
_imaps._tcp.example.com. IN SRV 0 1 993 mx.example.com.
autoconfig.example.com. IN CNAME mx.example.com.
`;

describe("parseZoneFile", () => {
  const records = parseZoneFile(zone);

  it("joins parenthesised multi-string TXT records", () => {
    expect(records[0]).toEqual({
      name: "v1-rsa-20261210._domainkey.example.com",
      type: "TXT",
      value: "v=DKIM1; k=rsa; h=sha256; p=MIIBIjANBgkqhkiG9w0BAQEF",
    });
  });

  it("parses MX, SRV, CNAME and TLSA lines", () => {
    expect(records.map((r) => `${r.type} ${r.name} ${r.value}`)).toEqual([
      "TXT v1-rsa-20261210._domainkey.example.com v=DKIM1; k=rsa; h=sha256; p=MIIBIjANBgkqhkiG9w0BAQEF",
      "TLSA _25._tcp.mx.example.com 3 1 1 daf8b855",
      "MX example.com 10 mx.example.com.",
      "TXT example.com v=spf1 mx -all",
      "SRV _imaps._tcp.example.com 0 1 993 mx.example.com.",
      "CNAME autoconfig.example.com mx.example.com.",
    ]);
  });
});
