import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export interface McpTool { name: string; description?: string; inputSchema: Record<string, unknown> }
export interface ToolOutcome { ok: boolean; data: any; text: string; ms: number }

/**
 * Genie talks to Twiggy exactly like Claude Desktop would: over HTTP to /mcp with the user's own bearer token.
 * No shortcut into the services, so what the agent can do is exactly what the MCP tools allow.
 */
export class TwiggyMcp {
  private constructor(private client: Client, public tools: McpTool[]) {}

  static async connect(baseUrl: string, token: string): Promise<TwiggyMcp> {
    const client = new Client({ name: 'twiggy-genie', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', baseUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const { tools } = await client.listTools();
    return new TwiggyMcp(client, tools as McpTool[]);
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const t0 = performance.now();
    try {
      const r: any = await this.client.callTool({ name, arguments: args });
      const text = (r.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
      let data = r.structuredContent;
      if (data === undefined) { try { data = JSON.parse(text); } catch { data = { text }; } }
      return { ok: !r.isError, data, text, ms: Math.round(performance.now() - t0) };
    } catch (e) {
      // Schema validation failures from the server (bad argument types) come back as protocol errors.
      const msg = (e as Error).message;
      return { ok: false, data: { error: { code: 'BAD_REQUEST', message: msg } }, text: msg, ms: Math.round(performance.now() - t0) };
    }
  }

  close() { return this.client.close().catch(() => {}); }
}
