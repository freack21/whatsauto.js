import { blue, red, green, yellow, gray, cyan } from "colorette";

/**
 * Minimal shape the logger needs (satisfied by AutoWA). Kept structural to
 * avoid a runtime circular import with ../WhatsApp.
 */
export interface LoggerOwner {
  options: {
    logging?: boolean;
    /** pino-compatible; when set, logs go there instead of the console. */
    logger?: { debug(o: unknown, m?: string): void; info(o: unknown, m?: string): void; warn(o: unknown, m?: string): void; error(o: unknown, m?: string): void };
  };
}

export default class Logger {
  private name: string;
  private autoWA: LoggerOwner;

  constructor(name: string, autoWA: LoggerOwner) {
    this.name = name;
    this.autoWA = autoWA;
  }

  private formatMessage(level: string, message: any): string {
    const levelColors: Record<string, (text: string) => string> = {
      DEBUG: blue,
      INFO: green,
      WARN: yellow,
      ERROR: red,
    };

    const timestamp = new Date().toISOString();
    const tag = levelColors[level](`[${level}]`);
    const scope = cyan(`[${this.name}]`);
    const msg = typeof message === "string" ? message : JSON.stringify(message, null, 2);

    return `${gray(timestamp)} ${tag} ${scope} ${msg}`;
  }

  public debug(message: any) {
    const external = this.autoWA.options.logger;
    if (external) return external.debug({ session: this.name }, typeof message === "string" ? message : JSON.stringify(message));
    this.autoWA.options.logging && console.debug(this.formatMessage("DEBUG", message));
  }

  public info(message: any) {
    const external = this.autoWA.options.logger;
    if (external) return external.info({ session: this.name }, typeof message === "string" ? message : JSON.stringify(message));
    this.autoWA.options.logging && console.info(this.formatMessage("INFO", message));
  }

  public warn(message: any) {
    const external = this.autoWA.options.logger;
    if (external) return external.warn({ session: this.name }, typeof message === "string" ? message : JSON.stringify(message));
    this.autoWA.options.logging && console.warn(this.formatMessage("WARN", message));
  }

  public error(message: any) {
    const external = this.autoWA.options.logger;
    if (external) return external.error({ session: this.name }, typeof message === "string" ? message : JSON.stringify(message));
    this.autoWA.options.logging && console.error(this.formatMessage("ERROR", message));
  }
}
