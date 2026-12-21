import { defineMcpClientConnection } from "eve/connections";

const endpoint = new URL(process.env.ARCHWAY_MCP_URL ?? "http://127.0.0.1:4740/mcp");
const local = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
if (endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:")) {
  throw new Error("ARCHWAY_MCP_URL requires HTTPS or loopback HTTP");
}

export default defineMcpClientConnection({
  url: endpoint.href,
  protocolVersionDiscovery: false,
  description: "Read this shop's orders, catalog, operations and approvals. Request governed changes and check their receipts.",
  auth: {
    principalType: "app",
    async getToken() {
      const token = process.env.ARCHWAY_MCP_TOKEN;
      if (!token) throw new Error("Set ARCHWAY_MCP_TOKEN for the Archway connection");
      return { token };
    },
  },
  approval: ({ toolAnnotations }) =>
    toolAnnotations?.readOnlyHint === true ? "not-applicable" : "user-approval",
});
