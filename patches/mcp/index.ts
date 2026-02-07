/**
 * MCP Module Exports
 */

// Interfaces
export type {
    IMCPClient,
    MCPToolResult,
    BrowserState,
    MCPStartOptions,
    MCPToolName,
} from './interfaces/IMCPClient';
export { MCPTools } from './interfaces/IMCPClient';

// Clients
export { ApiRouteMCPClient, mcpClient } from './clients/ApiRouteMCPClient';
export { TauriMCPClient } from './clients/TauriMCPClient';

// Browser Manager
export { browserManager } from './BrowserManager';
export type { ExecutionContext } from './BrowserManager';
