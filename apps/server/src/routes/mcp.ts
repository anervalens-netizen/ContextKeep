import { MemoryRuntime } from "../services/memory-runtime.js";
import path from "node:path";
import { WORKFLOW_SKILLS_CAPABILITIES, workflowSkillCatalog } from "../mcp/workflow-skills.js";
import { PANEL_SETTINGS_CAPABILITIES } from "../mcp/panel-settings.js";
import { betaEventHeaderMismatch, createBetaEventsServer } from "../mcp/beta-events.js";
import { WorkflowEvents } from "../services/workflow-events.js";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  createMcpHandler,
  isLegacyRequest,
  WebStandardStreamableHTTPServerTransport,
  type McpHandlerRequestOptions,
  type McpServerFactory,
} from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createContextKeepMcpServer } from "../mcp/tools.js";

/** Private transport: Secure MCP Tunnel authenticates the owner upstream;
 * a separate local bearer authenticates tunnel-client to ContextKeep.
 * Never publish this route as an unauthenticated public MCP endpoint.
 */
export function registerMcpRoutes(app: FastifyInstance): void {
  const { config, deps } = app.ck;
  const authEntries: Array<{ token: string; clientId: string | null; digest: Buffer; principal: string }> = [];
  if (config.mcpToken) {
    authEntries.push({
      token: config.mcpToken,
      clientId: config.mcpDefaultClientId,
      digest: crypto.createHash("sha256").update(`Bearer ${config.mcpToken}`).digest(),
      principal: crypto.createHash("sha256").update(config.mcpToken).digest("hex"),
    });
  }
  for (const [clientId, clientToken] of Object.entries(config.mcpClientTokens)) {
    authEntries.push({
      token: clientToken,
      clientId,
      digest: crypto.createHash("sha256").update(`Bearer ${clientToken}`).digest(),
      principal: crypto.createHash("sha256").update(clientToken).digest("hex"),
    });
  }
  const resolveAuth = (authorization: string | undefined) => {
    const actual = crypto.createHash("sha256").update(authorization ?? "").digest();
    let matched: (typeof authEntries)[number] | null = null;
    for (const entry of authEntries) {
      if (crypto.timingSafeEqual(actual, entry.digest)) matched = entry;
    }
    return matched;
  };
  const secrets = [...authEntries.map((entry) => entry.token), config.sessionSecret];
  const memoryAI = config.memoryAI && authEntries.length
    ? new MemoryRuntime(config.memoryAI, config.dataDir, [...secrets, config.metricsToken ?? "", config.oidc?.clientSecret ?? ""])
    : undefined;
  if (config.memoryAI) secrets.push(config.memoryAI.key);
  // A release missing its procedures must fail readiness instead of advertising broken skills.
  if (authEntries.length > 0) app.addHook("onReady", async () => { await workflowSkillCatalog(); });
  const allowedPrincipals = new Set(authEntries.map((entry) => entry.principal));
  const fallbackPrincipal = authEntries[0]?.principal;
  const workflowEvents = fallbackPrincipal
    ? new WorkflowEvents(deps, fallbackPrincipal, config.sessionSecret, undefined, allowedPrincipals)
    : undefined;
  let pumping: Promise<unknown> | undefined;
  const timer = workflowEvents ? setInterval(()=>{ if(!pumping) pumping=workflowEvents.pump().catch(()=>app.log.error("Workflow delivery failed; details omitted.")).finally(()=>{pumping=undefined;}); },2000) : undefined;
  timer?.unref();
  // preClose is deliberately before the root SQLite onClose ownership boundary.
  app.addHook("preClose", async () => {
    memoryAI?.close();
    if (timer) clearInterval(timer);
    await workflowEvents?.stopAndDrain();
    await pumping;
  });
  const factory: McpServerFactory = (ctx) => {
    const matched = resolveAuth(ctx.requestInfo?.headers.get("authorization") ?? undefined);
    return createContextKeepMcpServer(deps, secrets, {
      compactCatalog: ctx.requestInfo?.headers.get("x-contextkeep-catalog")==="compact",
      memoryAI: matched ? memoryAI : undefined,
      defaultClientId: matched?.clientId ?? config.mcpDefaultClientId,
      delegateWorkingMemory: config.mcpDelegateWorkingMemory,
      buildSha: config.buildSha,
      workflowEvents: matched ? workflowEvents?.forPrincipal(matched.principal) : workflowEvents,
      webDist: config.webDist,
      preferencesPath: path.join(config.dataDir, "panel-preferences.json"),
    });
  };
  const modernHandler = createMcpHandler(
    factory,
    {
      // Legacy traffic is routed below so the established JSON response mode
      // remains byte-compatible with the previous stateless transport.
      legacy: "reject",
      onerror: () => app.log.error("MCP handler failed; payload and credentials omitted."),
    },
  );
  // Release the official handler notification bus and request resources when
  // this Fastify instance closes, including isolated fixtures and restarts.
  app.addHook("onClose", async () => { await modernHandler.close(); });
  const mcpHandler = {
    fetch: async (request: Request, options?: McpHandlerRequestOptions): Promise<Response> => {
      if (!(await isLegacyRequest(request, options?.parsedBody, { maxRequestBodySize: 128 * 1024 }))) {
        const response=await modernHandler.fetch(request, options);
        // SDK 2.1.0 drops the draft events capability from its closed modern schema.
        // Decorate only authenticated discovery responses; protocol handlers remain SDK-owned.
        const method=(options?.parsedBody as {method?:string}|undefined)?.method;
        if(method==="server/discover" && response.ok && response.headers.get("content-type")?.includes("application/json")) {
          const body=await response.json() as {result?:{capabilities?:Record<string,unknown>}};
          if(body.result?.capabilities) {
            if(workflowEvents)body.result.capabilities.events={};
            // SDK2 discovery filters draft extensions; publish the installed native contract on the wire.
            for (const key of ["extensions", "experimental"] as const) {
              body.result.capabilities[key] = { ...(body.result.capabilities[key] as Record<string, unknown> ?? {}), ...PANEL_SETTINGS_CAPABILITIES[key], ...(key === "extensions" ? WORKFLOW_SKILLS_CAPABILITIES : {}) };
            }
          }
          const headers=new Headers(response.headers);headers.delete("content-length");
          return new Response(JSON.stringify(body),{status:response.status,headers});
        }
        return response;
      }
      const server = await factory({ era: "legacy", ...options?.authInfo && { authInfo: options.authInfo }, requestInfo: request });
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        maxRequestBodySize: 128 * 1024,
      });
      try {
        await server.connect(transport);
        return await transport.handleRequest(request, options);
      } finally {
        await server.close();
      }
    },
  };
  const beta = createMcpHandler((ctx) => {
    const matched = resolveAuth(ctx.requestInfo?.headers.get("authorization") ?? undefined);
    return createBetaEventsServer(deps, matched?.principal ?? fallbackPrincipal!, config.sessionSecret);
  }, {
    legacy: "reject",
    onerror: () => app.log.error("MCP beta handler failed; details omitted."),
  });
  app.addHook("onClose", async () => { await beta.close(); });
  const betaHandler = {
    fetch: async (request: Request, options?: McpHandlerRequestOptions) =>
      betaEventHeaderMismatch(request, options?.parsedBody) ?? beta.fetch(request, options),
  };
  const adapterOptions = {
    maxRequestBodySize: 128 * 1024,
    onerror: () => app.log.error("MCP node adapter failed; payload and credentials omitted."),
  };
  const endpoints = [
    ["/mcp", toNodeHandler(mcpHandler, adapterOptions)],
    ["/mcp/events-beta", toNodeHandler(betaHandler, adapterOptions)],
  ] as const;
  for (const [url, handler] of endpoints) app.route({
    method: ["POST", "GET", "DELETE"], url, bodyLimit: 128 * 1024,
    config: { rateLimit: false },
    errorHandler: (error, _request, reply) => {
      // Parser errors can contain submitted text. Do not log or echo them.
      const status = [400, 413, 415, 429].includes(error.statusCode ?? 0) ? error.statusCode! : 500;
      if (status === 429) {
        const delay = Number(reply.getHeader("retry-after"));
        return reply.header("cache-control", "no-store").code(429).send({
          error: "MCP rate limit exceeded.", code: "rate_limit",
          retryAfterSeconds: Number.isSafeInteger(delay) && delay >= 0 ? delay : null,
        });
      }
      return reply.code(status).send({ error: "Invalid or failed MCP request." });
    },
    // Rate-limit BEFORE auth can short-circuit; rejected credentials count too.
    onRequest: [app.rateLimit({ max: 120, timeWindow: "1 minute" }), async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (authEntries.length === 0) return reply.code(404).send({ error: "MCP is not configured." });
      if (!resolveAuth(request.headers.authorization)) {
        return reply.header("www-authenticate", 'Bearer realm="ContextKeep MCP local transport"')
          .code(401).send({ error: "MCP authentication required." });
      }
      // This endpoint is server-to-server only. Browser cookies never grant MCP access.
      if (request.headers.origin) return reply.code(403).send({ error: "Browser origins are not allowed." });
      if (request.method !== "POST") return reply.header("allow", "POST").code(405).send({ error: "Use POST for stateless MCP." });
    }],
    handler: async (request, reply) => {
      reply.hijack();
      reply.raw.setHeader("cache-control", "no-store");
      await handler(request.raw, reply.raw, request.body);
    },
  });
}
