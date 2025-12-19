/**
 * WebSocket 封装类
 * 支持心跳检测、自动重连、消息队列等功能
 */

// WebSocket 连接状态枚举
export const WebSocketStatus = {
  CONNECTING: "CONNECTING", // 连接中
  OPEN: "OPEN", // 已连接
  CLOSING: "CLOSING", // 关闭中
  CLOSED: "CLOSED", // 已关闭
  RECONNECTING: "RECONNECTING", // 重连中
} as const;

export type WebSocketStatusType = typeof WebSocketStatus[keyof typeof WebSocketStatus];

// WebSocket 配置选项
export interface WebSocketOptions {
  /** 心跳间隔时间（毫秒），默认 30000ms */
  heartbeatInterval?: number;
  /** 心跳超时时间（毫秒），默认 60000ms */
  heartbeatTimeout?: number;
  /** 重连间隔时间（毫秒），默认 3000ms */
  reconnectInterval?: number;
  /** 最大重连次数，默认无限重连 */
  maxReconnectAttempts?: number;
  /** 是否自动重连，默认 true */
  autoReconnect?: boolean;
  /** 连接超时时间（毫秒），默认 10000ms */
  connectTimeout?: number;
  /** 是否在连接时发送初始化数据，默认 true */
  sendInitData?: boolean;
  /** 自定义协议 */
  protocols?: string | string[];
}

// WebSocket 事件回调
export interface WebSocketCallbacks {
  /** 连接成功回调 */
  onOpen?: (event: Event) => void;
  /** 接收消息回调 */
  onMessage?: (data: any, event: MessageEvent) => void;
  /** 连接关闭回调 */
  onClose?: (event: CloseEvent) => void;
  /** 连接错误回调 */
  onError?: (event: Event) => void;
  /** 重连回调 */
  onReconnect?: (attempt: number) => void;
  /** 重连失败回调 */
  onReconnectFailed?: () => void;
}

// 心跳消息类型
interface HeartbeatMessage {
  type: "ping" | "pong";
  timestamp: number;
}

export class WebSocketClient {
  private url: string;
  private initData: any;
  private options: Required<WebSocketOptions>;
  private callbacks: WebSocketCallbacks;
  private ws: WebSocket | null = null;
  private status: WebSocketStatusType = WebSocketStatus.CLOSED;
  private heartbeatTimer: number | null = null;
  private heartbeatTimeoutTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempts: number = 0;
  private messageQueue: any[] = [];
  private connectTimeoutTimer: number | null = null;
  private isManualClose: boolean = false; // 是否手动关闭

  constructor(
    url: string,
    data?: any,
    options?: WebSocketOptions,
    callbacks?: WebSocketCallbacks
  ) {
    this.url = url;
    this.initData = data;
    this.options = {
      heartbeatInterval: options?.heartbeatInterval ?? 30000,
      heartbeatTimeout: options?.heartbeatTimeout ?? 60000,
      reconnectInterval: options?.reconnectInterval ?? 3000,
      maxReconnectAttempts: options?.maxReconnectAttempts ?? Infinity,
      autoReconnect: options?.autoReconnect ?? true,
      connectTimeout: options?.connectTimeout ?? 10000,
      sendInitData: options?.sendInitData ?? true,
      protocols: options?.protocols ?? [],
    };
    this.callbacks = callbacks || {};
  }

  /**
   * 连接 WebSocket
   */
  public connect(): void {
    if (this.status === WebSocketStatus.OPEN || this.status === WebSocketStatus.CONNECTING) {
      console.warn("[WebSocket] 连接已存在或正在连接中");
      return;
    }

    this.isManualClose = false;
    this.status = WebSocketStatus.CONNECTING;

    try {
      // 创建 WebSocket 连接
      if (this.options.protocols && this.options.protocols.length > 0) {
        this.ws = new WebSocket(this.url, this.options.protocols);
      } else {
        this.ws = new WebSocket(this.url);
      }

      this.setupEventHandlers();
      this.startConnectTimeout();
    } catch (error) {
      console.error("[WebSocket] 连接创建失败:", error);
      this.status = WebSocketStatus.CLOSED;
      this.handleError(error as Event);
      this.scheduleReconnect();
    }
  }

  /**
   * 设置事件处理器
   */
  private setupEventHandlers(): void {
    if (!this.ws) return;

    // 连接打开
    this.ws.onopen = (event: Event) => {
      this.clearConnectTimeout();
      this.status = WebSocketStatus.OPEN;
      this.reconnectAttempts = 0;
      console.log("[WebSocket] 连接成功");

      // 发送初始化数据
      if (this.options.sendInitData && this.initData) {
        this.send(this.initData);
      }

      // 发送队列中的消息
      this.flushMessageQueue();

      // 启动心跳
      this.startHeartbeat();

      // 触发回调
      this.callbacks.onOpen?.(event);
    };

    // 接收消息
    this.ws.onmessage = (event: MessageEvent) => {
      try {
        // 处理心跳消息
        if (this.isHeartbeatMessage(event.data)) {
          this.handleHeartbeat(event.data);
          return;
        }

        // 解析消息
        let data: any;
        if (typeof event.data === "string") {
          try {
            data = JSON.parse(event.data);
          } catch {
            data = event.data;
          }
        } else {
          data = event.data;
        }

        // 触发回调
        this.callbacks.onMessage?.(data, event);
      } catch (error) {
        console.error("[WebSocket] 消息处理失败:", error);
      }
    };

    // 连接关闭
    this.ws.onclose = (event: CloseEvent) => {
      this.clearConnectTimeout();
      this.clearHeartbeat();
      this.status = WebSocketStatus.CLOSED;
      console.log("[WebSocket] 连接关闭", {
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean,
      });

      // 触发回调
      this.callbacks.onClose?.(event);

      // 如果不是手动关闭，则尝试重连
      if (!this.isManualClose && this.options.autoReconnect) {
        this.scheduleReconnect();
      }
    };

    // 连接错误
    this.ws.onerror = (event: Event) => {
      this.clearConnectTimeout();
      console.error("[WebSocket] 连接错误");
      this.handleError(event);
    };
  }

  /**
   * 发送消息
   */
  public send(data: any): boolean {
    if (this.status !== WebSocketStatus.OPEN || !this.ws) {
      console.warn("[WebSocket] 连接未建立，消息已加入队列");
      this.messageQueue.push(data);
      return false;
    }

    try {
      const message = typeof data === "string" ? data : JSON.stringify(data);
      this.ws.send(message);
      return true;
    } catch (error) {
      console.error("[WebSocket] 消息发送失败:", error);
      this.messageQueue.push(data);
      return false;
    }
  }

  /**
   * 发送队列中的消息
   */
  private flushMessageQueue(): void {
    while (this.messageQueue.length > 0 && this.status === WebSocketStatus.OPEN) {
      const message = this.messageQueue.shift();
      if (message) {
        this.send(message);
      }
    }
  }

  /**
   * 启动心跳
   */
  private startHeartbeat(): void {
    this.clearHeartbeat();

    this.heartbeatTimer = window.setInterval(() => {
      if (this.status === WebSocketStatus.OPEN && this.ws) {
        const pingMessage: HeartbeatMessage = {
          type: "ping",
          timestamp: Date.now(),
        };
        this.ws.send(JSON.stringify(pingMessage));

        // 设置心跳超时检测
        this.heartbeatTimeoutTimer = window.setTimeout(() => {
          console.warn("[WebSocket] 心跳超时，连接可能已断开");
          if (this.ws) {
            this.ws.close();
          }
        }, this.options.heartbeatTimeout);
      }
    }, this.options.heartbeatInterval);
  }

  /**
   * 处理心跳消息
   */
  private handleHeartbeat(data: string | Blob | ArrayBuffer): void {
    try {
      let message: HeartbeatMessage;
      if (typeof data === "string") {
        message = JSON.parse(data);
      } else {
        return;
      }

      if (message.type === "pong") {
        // 收到服务器响应，清除超时定时器
        this.clearHeartbeatTimeout();
      } else if (message.type === "ping") {
        // 收到服务器心跳，回复 pong
        const pongMessage: HeartbeatMessage = {
          type: "pong",
          timestamp: Date.now(),
        };
        this.send(pongMessage);
      }
    } catch (error) {
      // 忽略解析错误
    }
  }

  /**
   * 判断是否为心跳消息
   */
  private isHeartbeatMessage(data: string | Blob | ArrayBuffer): boolean {
    if (typeof data !== "string") return false;
    try {
      const message = JSON.parse(data);
      return message?.type === "ping" || message?.type === "pong";
    } catch {
      return false;
    }
  }

  /**
   * 清除心跳定时器
   */
  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearHeartbeatTimeout();
  }

  /**
   * 清除心跳超时定时器
   */
  private clearHeartbeatTimeout(): void {
    if (this.heartbeatTimeoutTimer !== null) {
      clearTimeout(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = null;
    }
  }

  /**
   * 启动连接超时检测
   */
  private startConnectTimeout(): void {
    this.connectTimeoutTimer = window.setTimeout(() => {
      if (this.status === WebSocketStatus.CONNECTING) {
        console.error("[WebSocket] 连接超时");
        if (this.ws) {
          this.ws.close();
        }
        this.status = WebSocketStatus.CLOSED;
        this.scheduleReconnect();
      }
    }, this.options.connectTimeout);
  }

  /**
   * 清除连接超时定时器
   */
  private clearConnectTimeout(): void {
    if (this.connectTimeoutTimer !== null) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
  }

  /**
   * 安排重连
   */
  private scheduleReconnect(): void {
    if (!this.options.autoReconnect || this.isManualClose) {
      return;
    }

    if (this.reconnectAttempts >= this.options.maxReconnectAttempts) {
      console.error("[WebSocket] 达到最大重连次数，停止重连");
      this.callbacks.onReconnectFailed?.();
      return;
    }

    this.reconnectAttempts++;
    this.status = WebSocketStatus.RECONNECTING;

    console.log(
      `[WebSocket] ${this.options.reconnectInterval}ms 后尝试第 ${this.reconnectAttempts} 次重连`
    );

    this.reconnectTimer = window.setTimeout(() => {
      this.callbacks.onReconnect?.(this.reconnectAttempts);
      this.connect();
    }, this.options.reconnectInterval);
  }

  /**
   * 处理错误
   */
  private handleError(event: Event): void {
    this.callbacks.onError?.(event);
  }

  /**
   * 关闭连接
   */
  public close(code?: number, reason?: string): void {
    this.isManualClose = true;
    this.clearHeartbeat();
    this.clearConnectTimeout();
    this.clearReconnectTimer();

    if (this.ws) {
      this.status = WebSocketStatus.CLOSING;
      this.ws.close(code || 1000, reason || "正常关闭");
      this.ws = null;
    }

    this.status = WebSocketStatus.CLOSED;
  }

  /**
   * 清除重连定时器
   */
  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  /**
   * 获取当前连接状态
   */
  public getStatus(): WebSocketStatusType {
    return this.status;
  }

  /**
   * 是否已连接
   */
  public isConnected(): boolean {
    return this.status === WebSocketStatus.OPEN && this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * 获取重连次数
   */
  public getReconnectAttempts(): number {
    return this.reconnectAttempts;
  }

  /**
   * 重置重连次数
   */
  public resetReconnectAttempts(): void {
    this.reconnectAttempts = 0;
  }

  /**
   * 更新回调函数
   */
  public updateCallbacks(callbacks: Partial<WebSocketCallbacks>): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }
}

/**
 * 创建 WebSocket 连接的便捷函数
 * @param url WebSocket 连接地址
 * @param data 连接参数（初始化数据）
 * @param options 配置选项
 * @param callbacks 事件回调
 * @returns WebSocketClient 实例
 */
export function createWebSocket(
  url: string,
  data?: any,
  options?: WebSocketOptions,
  callbacks?: WebSocketCallbacks
): WebSocketClient {
  const client = new WebSocketClient(url, data, options, callbacks);
  client.connect();
  return client;
}

// 默认导出
export default WebSocketClient;
