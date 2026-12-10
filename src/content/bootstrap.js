(async () => {
  "use strict";

  if (
    globalThis
      .__SSP3_CONTENT_BOOTSTRAPPED__
  ) {
    return;
  }

  globalThis
    .__SSP3_CONTENT_BOOTSTRAPPED__ =
    true;

  const extensionBase =
    chrome.runtime.getURL("");

  const token =
    createSecureToken();

  let currentState = null;
  let adapter = null;
  let orderMachine = null;
  let overlay = null;
  let destroyed = false;
  let snapshotTimer = null;

  try {
    const [
      constantsModule,
      messagesModule,
      platformModule,
      tradingViewModule,
      pocketOptionModule,
      orderModule,
      overlayModule
    ] = await Promise.all([
      import(
        `${extensionBase}src/shared/constants.js`
      ),
      import(
        `${extensionBase}src/shared/messages.js`
      ),
      import(
        `${extensionBase}src/content/platform.js`
      ),
      import(
        `${extensionBase}src/content/tradingview-adapter.js`
      ),
      import(
        `${extensionBase}src/content/pocketoption-adapter.js`
      ),
      import(
        `${extensionBase}src/content/order-state-machine.js`
      ),
      import(
        `${extensionBase}src/content/overlay.js`
      )
    ]);

    const {
      MESSAGE_TYPES
    } = constantsModule;

    const {
      createMessage,
      isExtensionMessage
    } = messagesModule;

    const {
      ContentPlatform,
      detectPlatform,
      isAllowedLocation
    } = platformModule;

    const {
      TradingViewAdapter
    } = tradingViewModule;

    const {
      PocketOptionAdapter
    } = pocketOptionModule;

    const {
      OrderStateMachine
    } = orderModule;

    const {
      OverlayController
    } = overlayModule;

    if (
      !isAllowedLocation(
        window.location
      )
    ) {
      return;
    }

    const platform =
      detectPlatform(
        window.location
      );

    injectMainWorldScript(
      "src/content/page-bridge.js",
      token
    );

    injectMainWorldScript(
      "src/content/ws-hook.js",
      token
    );

    if (
      platform ===
      ContentPlatform.TRADING_VIEW
    ) {
      adapter =
        new TradingViewAdapter({
          logger:
            createLogger(
              "tradingview"
            ),

          onMarketData:
            sendMarketData
        });
    }

    if (
      platform ===
      ContentPlatform.POCKET_OPTION
    ) {
      adapter =
        new PocketOptionAdapter({
          logger:
            createLogger(
              "pocketoption"
            ),

          onMarketData:
            sendMarketData,

          onAccount:
            updateAccount,

          onMarket:
            updateMarket
        });

      adapter.start();

      orderMachine =
        new OrderStateMachine({
          logger:
            createLogger(
              "order"
            ),

          stateProvider:
            () =>
              currentState
        });

      globalThis
        .__SSP3_EXECUTE_TRADE__ =
        async (
          request,
          state
        ) => {
          return orderMachine.execute(
            request,
            state ||
              currentState
          );
        };
    }

    overlay =
      new OverlayController({
        platform,

        stateProvider:
          () =>
            currentState,

        sendRuntime
      });

    overlay.start();

    window.addEventListener(
      "message",
      handleWindowMessage
    );

    chrome.runtime.onMessage
      .addListener(
        handleRuntimeMessage
      );

    window.addEventListener(
      "pagehide",
      destroy,
      {
        once: true
      }
    );

    window.addEventListener(
      "beforeunload",
      destroy,
      {
        once: true
      }
    );

    const readyResponse =
      await sendRuntime(
        MESSAGE_TYPES.CONTENT_READY,
        {
          platform,
          href:
            window.location.href
        }
      );

    if (
      readyResponse?.state
    ) {
      currentState =
        readyResponse.state;

      applyStateToAdapter();

      overlay?.render(true);
    }

    if (
      platform ===
      ContentPlatform.POCKET_OPTION &&
      adapter
    ) {
      await sendPocketSnapshot();

      snapshotTimer =
        setInterval(
          sendPocketSnapshot,
          5000
        );
    }

    async function sendPocketSnapshot() {
      if (
        destroyed ||
        !adapter ||
        typeof adapter.getSnapshot !==
          "function"
      ) {
        return;
      }

      try {
        const snapshot =
          adapter.getSnapshot();

        await sendRuntime(
          MESSAGE_TYPES.PAGE_EVENT,
          {
            type:
              "POCKET_SNAPSHOT",
            snapshot
          }
        );
      } catch (error) {
        await sendDiagnostic(
          "WARN",
          "content:snapshot",
          "Pocket Option snapshot failed",
          {
            error:
              error?.message ||
              String(error)
          }
        );
      }
    }

    function handleWindowMessage(
      event
    ) {
      if (destroyed) return;
      if (event.source !== window) return;

      if (
        event.origin !==
        window.location.origin
      ) {
        return;
      }

      const data =
        event.data;

      if (
        !data ||
        typeof data !== "object"
      ) {
        return;
      }

      if (
        data.namespace !==
        "__SSP3_PAGE__"
      ) {
        return;
      }

      if (
        data.token !== token
      ) {
        return;
      }

      if (
        typeof data.type !==
        "string"
      ) {
        return;
      }

      if (
        !Number.isFinite(
          data.ts
        )
      ) {
        return;
      }

      if (
        Math.abs(
          Date.now() -
          data.ts
        ) > 60_000
      ) {
        return;
      }

      const cleanEvent =
        sanitizePageEvent(data);

      if (!cleanEvent) return;

      try {
        adapter?.handlePageEvent(
          cleanEvent
        );
      } catch (error) {
        void sendDiagnostic(
          "ERROR",
          "content:adapter",
          "Adapter page-event failure",
          {
            type:
              cleanEvent.type,

            error:
              error?.message ||
              String(error)
          }
        );
      }

      if (
        cleanEvent.type ===
          "HOOK_READY" ||
        cleanEvent.type ===
          "DOM_READY" ||
        cleanEvent.type ===
          "URL_CHANGED"
      ) {
        void sendRuntime(
          MESSAGE_TYPES.PAGE_EVENT,
          {
            type:
              cleanEvent.type,

            ...cleanEvent.payload
          }
        );
      }
    }

    function handleRuntimeMessage(
      message,
      sender,
      sendResponse
    ) {
      if (
        !isExtensionMessage(
          message
        )
      ) {
        return false;
      }

      Promise.resolve()
        .then(async () => {
          if (
            message.type ===
            MESSAGE_TYPES.STATE_CHANGED
          ) {
            const incoming =
              message.payload?.state;

            if (
              incoming &&
              typeof incoming ===
                "object"
            ) {
              currentState =
                incoming;

              applyStateToAdapter();

              overlay?.render(true);
            }

            return {
              ok: true
            };
          }

          if (
            message.type ===
            MESSAGE_TYPES
              .GET_ACTIVE_TAB_STATUS
          ) {
            return {
              ok: true,
              platform,
              href:
                window.location.href,

              adapter:
                adapter?.getSnapshot?.() ||
                null,

              orderMachine:
                Boolean(
                  orderMachine
                )
            };
          }

          if (
            message.type ===
            MESSAGE_TYPES
              .FORCE_SYMBOL_SWITCH
          ) {
            return {
              ok: false,
              error:
                "تعویض خودکار نماد تا زمان ثبت selector دقیق دارایی غیرفعال است."
            };
          }

          if (
            message.type ===
            MESSAGE_TYPES
              .EXECUTE_TRADE
          ) {
            if (
              platform !==
              ContentPlatform
                .POCKET_OPTION
            ) {
              return {
                ok: false,
                error:
                  "معامله فقط در تب Pocket Option قابل اجرا است."
              };
            }

            if (!orderMachine) {
              return {
                ok: false,
                error:
                  "ماشین اجرای سفارش آماده نیست."
              };
            }

            return orderMachine.execute(
              message.payload
                ?.request,
              currentState
            );
          }

          return {
            ok: false,
            error:
              `Unsupported content message: ${message.type}`
          };
        })
        .then((response) => {
          sendResponse(
            response
          );
        })
        .catch((error) => {
          sendResponse({
            ok: false,
            error:
              error?.message ||
              String(error)
          });
        });

      return true;
    }

    function applyStateToAdapter() {
      if (
        !adapter ||
        platform !==
          ContentPlatform
            .POCKET_OPTION
      ) {
        return;
      }

      const timeframe =
        Number(
          currentState
            ?.settings
            ?.timeframeSeconds
        );

      if (
        Number.isInteger(
          timeframe
        ) &&
        timeframe > 0
      ) {
        adapter.setTimeframeSeconds(
          timeframe
        );
      }
    }

    async function sendMarketData(
      marketData
    ) {
      if (destroyed) return;

      if (
        !marketData ||
        typeof marketData !==
          "object"
      ) {
        return;
      }

      if (
        !marketData.symbol ||
        !Number.isFinite(
          Number(
            marketData.price
          )
        )
      ) {
        return;
      }

      try {
        const response =
          await sendRuntime(
            MESSAGE_TYPES.MARKET_DATA,
            marketData
          );

        if (
          response &&
          response.ok === false
        ) {
          await sendDiagnostic(
            "WARN",
            "content:market-data",
            "Market data was rejected",
            {
              error:
                response.error,
              symbol:
                marketData.symbol,
              price:
                marketData.price,
              candles:
                marketData.candles
                  ?.length || 0
            }
          );
        }
      } catch (error) {
        await sendDiagnostic(
          "WARN",
          "content:market-data",
          "Sending market data failed",
          {
            error:
              error?.message ||
              String(error)
          }
        );
      }
    }

    async function updateAccount(
      account
    ) {
      if (
        !account ||
        typeof account !==
          "object"
      ) {
        return;
      }

      const previous =
        currentState
          ?.runtime
          ?.currentAccount;

      if (
        previous &&
        sameAccountSnapshot(
          previous,
          account
        )
      ) {
        return;
      }

      currentState =
        mergeLocalRuntime(
          currentState,
          {
            currentAccount:
              account
          }
        );

      overlay?.render(true);

      const response =
        await sendRuntime(
          MESSAGE_TYPES.PAGE_EVENT,
          {
            type:
              "ACCOUNT_CHANGED",
            account
          }
        );

      if (
        response &&
        response.ok === false
      ) {
        await sendDiagnostic(
          "WARN",
          "content:account",
          "Account update rejected",
          {
            error:
              response.error
          }
        );
      }
    }

    async function updateMarket(
      market
    ) {
      if (
        !market ||
        typeof market !==
          "object"
      ) {
        return;
      }

      const previous =
        currentState
          ?.runtime
          ?.currentMarket;

      if (
        previous &&
        sameMarketSnapshot(
          previous,
          market
        )
      ) {
        return;
      }

      currentState =
        mergeLocalRuntime(
          currentState,
          {
            currentMarket: {
              ...(previous || {}),
              ...market
            }
          }
        );

      overlay?.render(true);

      await sendRuntime(
        MESSAGE_TYPES.PAGE_EVENT,
        {
          type:
            "MARKET_CHANGED",
          market
        }
      );
    }

    async function sendRuntime(
      type,
      payload = {}
    ) {
      return chrome.runtime
        .sendMessage(
          createMessage(
            type,
            payload,
            {
              platform,
              href:
                window.location.href,
              ts:
                Date.now()
            }
          )
        );
    }

    async function sendDiagnostic(
      level,
      scope,
      message,
      data = {}
    ) {
      try {
        await sendRuntime(
          MESSAGE_TYPES
            .DIAGNOSTIC_EVENT,
          {
            entry: {
              ts:
                Date.now(),
              level,
              scope,
              message,
              data
            }
          }
        );
      } catch {
        // Diagnostics must not break execution.
      }
    }

    function injectMainWorldScript(
      path,
      bridgeToken
    ) {
      const element =
        document.createElement(
          "script"
        );

      element.src =
        chrome.runtime.getURL(
          path
        );

      element.dataset.sspToken =
        bridgeToken;

      element.async = false;

      element.addEventListener(
        "load",
        () => {
          element.remove();
        },
        {
          once: true
        }
      );

      element.addEventListener(
        "error",
        () => {
          void sendDiagnostic(
            "ERROR",
            "content:inject",
            `Failed to inject ${path}`
          );

          element.remove();
        },
        {
          once: true
        }
      );

      (
        document.documentElement ||
        document.head ||
        document
      ).appendChild(element);
    }

    function createLogger(scope) {
      return {
        debug(message, data) {
          if (
            currentState
              ?.settings
              ?.debugMode
          ) {
            void sendDiagnostic(
              "DEBUG",
              `content:${scope}`,
              message,
              data
            );
          }
        },

        info(message, data) {
          void sendDiagnostic(
            "INFO",
            `content:${scope}`,
            message,
            data
          );
        },

        warn(message, data) {
          void sendDiagnostic(
            "WARN",
            `content:${scope}`,
            message,
            data
          );
        },

        error(message, data) {
          void sendDiagnostic(
            "ERROR",
            `content:${scope}`,
            message,
            data
          );
        }
      };
    }

    function destroy() {
      if (destroyed) return;

      destroyed = true;

      clearInterval(
        snapshotTimer
      );

      window.removeEventListener(
        "message",
        handleWindowMessage
      );

      chrome.runtime.onMessage
        .removeListener(
          handleRuntimeMessage
        );

      adapter?.stop?.();
      overlay?.stop?.();

      if (
        globalThis
          .__SSP3_EXECUTE_TRADE__
      ) {
        delete globalThis
          .__SSP3_EXECUTE_TRADE__;
      }
    }
  } catch (error) {
    console.error(
      "[SabzSignal Pro] Content bootstrap failed",
      error
    );

    try {
      chrome.runtime.sendMessage({
        namespace:
          "sabzsignal-pro",
        version:
          "3.0.0",
        id:
          `bootstrap_${Date.now()}`,
        type:
          "DIAGNOSTIC_EVENT",
        payload: {
          entry: {
            ts:
              Date.now(),
            level:
              "CRITICAL",
            scope:
              "content:bootstrap",
            message:
              error?.message ||
              String(error),
            data: {
              stack:
                error?.stack || ""
            }
          }
        },
        meta: {
          ts:
            Date.now()
        }
      });
    } catch {
      // Ignore secondary failure.
    }
  }
})();

function createSecureToken() {
  const bytes =
    new Uint8Array(32);

  crypto.getRandomValues(
    bytes
  );

  return Array.from(
    bytes,
    (byte) =>
      byte
        .toString(16)
        .padStart(2, "0")
  ).join("");
}

function sanitizePageEvent(data) {
  const allowedTypes =
    new Set([
      "HOOK_READY",
      "WS_OPEN",
      "WS_CLOSE",
      "WS_ERROR",
      "WS_MESSAGE",
      "URL_CHANGED",
      "DOM_READY"
    ]);

  if (
    !allowedTypes.has(
      data.type
    )
  ) {
    return null;
  }

  const payload =
    data.payload &&
    typeof data.payload ===
      "object"
      ? data.payload
      : {};

  if (
    data.type ===
    "WS_MESSAGE"
  ) {
    const text =
      payload.text;

    if (
      typeof text !==
        "string" ||
      text.length === 0 ||
      text.length >
        1_000_000
    ) {
      return null;
    }

    if (
      payload.direction !==
        "incoming" &&
      payload.direction !==
        "outgoing"
    ) {
      return null;
    }

    return {
      type:
        data.type,

      ts:
        data.ts,

      payload: {
        socketId:
          String(
            payload.socketId ||
            ""
          ).slice(0, 120),

        url:
          String(
            payload.url || ""
          ).slice(0, 1000),

        protocol:
          String(
            payload.protocol ||
            ""
          ).slice(0, 100),

        direction:
          payload.direction,

        text,

        dataType:
          String(
            payload.dataType ||
            ""
          ).slice(0, 100),

        byteLength:
          Number(
            payload.byteLength ||
            text.length
          ),

        frameNumber:
          Number(
            payload.frameNumber ||
            0
          ),

        receivedAt:
          Number(
            payload.receivedAt ||
            data.ts
          )
      }
    };
  }

  return {
    type:
      data.type,
    ts:
      data.ts,
    payload
  };
}

function sameAccountSnapshot(
  first,
  second
) {
  return (
    first.type ===
      second.type &&
    first.id ===
      second.id &&
    first.currency ===
      second.currency &&
    first.balance ===
      second.balance &&
    first.payoutPercent ===
      second.payoutPercent &&
    first.rawLabel ===
      second.rawLabel
  );
}

function sameMarketSnapshot(
  first,
  second
) {
  return (
    first.symbol ===
      second.symbol &&
    first.price ===
      second.price &&
    first.timeframeSeconds ===
      second.timeframeSeconds &&
    first.dataStatus ===
      second.dataStatus
  );
}

function mergeLocalRuntime(
  state,
  patch
) {
  if (!state) {
    return {
      runtime:
        patch
    };
  }

  return {
    ...state,

    runtime: {
      ...(state.runtime || {}),
      ...patch
    }
  };
}