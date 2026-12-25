import type { Connector } from '../types.js';
import { AgentJsonlConnector } from './agent-jsonl.js';
import { AntigravityConnector } from './antigravity.js';
import { BookmarksJsonConnector } from './bookmarks-json.js';
import { LocalFilesConnector } from './local-files.js';
import { MarkdownDirConnector } from './markdown-dir.js';
import { PdfConnector } from './pdf.js';
import { WebUrlConnector } from './web-url.js';

export interface ConnectorSummary {
  name: string;
  description: string;
}

/**
 * Registry of built-in and custom third-party MemLoom connectors.
 *
 * Third-party developers can implement the `Connector` interface in <100 lines
 * and register it via `registry.register(myConnector)`.
 */
export class ConnectorRegistry {
  private readonly connectors = new Map<string, Connector>();

  register(
    connector: Connector,
    options?: { overwrite?: boolean }
  ): this {
    const name = connector.name?.trim();
    if (!name) {
      throw new Error('Connector must declare a non-empty `name`.');
    }
    if (!options?.overwrite && this.connectors.has(name)) {
      throw new Error(
        `Connector "${name}" is already registered. Pass { overwrite: true } to replace it.`
      );
    }
    this.connectors.set(name, connector);
    return this;
  }

  unregister(name: string): boolean {
    return this.connectors.delete(name);
  }

  get(name: string): Connector | undefined {
    return this.connectors.get(name);
  }

  require(name: string): Connector {
    const found = this.connectors.get(name);
    if (!found) {
      const available = Array.from(this.connectors.keys()).sort().join(', ');
      throw new Error(
        `Unknown connector "${name}". Registered connectors: ${available || '(none)'}`
      );
    }
    return found;
  }

  has(name: string): boolean {
    return this.connectors.has(name);
  }

  list(): Connector[] {
    return Array.from(this.connectors.values());
  }

  listSummaries(): ConnectorSummary[] {
    return this.list().map((c) => ({
      name: c.name,
      description: c.description,
    }));
  }
}

/** Create a ConnectorRegistry pre-loaded with all built-in MemLoom connectors. */
export function createDefaultConnectorRegistry(): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  registry
    .register(new AntigravityConnector())
    .register(new AgentJsonlConnector())
    .register(new LocalFilesConnector())
    .register(new MarkdownDirConnector())
    .register(new BookmarksJsonConnector())
    .register(new WebUrlConnector())
    .register(new PdfConnector());
  return registry;
}
