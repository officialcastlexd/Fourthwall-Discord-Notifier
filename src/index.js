const encoder = new TextEncoder();

const DISCORD_PURPLE = 0x9146FF;

const FOURTHWALL_API =
  "https://api.fourthwall.com/open-api/v1.0/";

const SHOP_API = FOURTHWALL_API + "shops/current";
const PRODUCT_API = FOURTHWALL_API + "products/";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Health check
    if (request.method === "GET" && url.pathname === "/") {
      return Response.json({
        status: "online",
        service: "Fourthwall Discord Notifier"
      });
    }

    // PNG preview using Cloudflare Browser Run
    if (request.method === "GET" && url.pathname === "/preview.png") {
      try {
        const screenshot = await env.BROWSER.quickAction("screenshot", {
          url: `${url.origin}/preview`,
          selector: ".notification",
          viewport: {
            width: 1000,
            height: 1400
          },
          screenshotOptions: {
            fullPage: false,
            type: "png"
          },
          gotoOptions: {
            waitUntil: "networkidle0",
            timeout: 30000
          }
        });

        if (!screenshot.ok) {
          return screenshot;
        }

        const headers = new Headers(screenshot.headers);
        headers.set("Content-Type", "image/png");
        headers.set("Cache-Control", "no-store");

        return new Response(screenshot.body, {
          status: screenshot.status,
          headers
        });

      } catch (error) {
        return new Response("PNG screenshot failed: " + error.message, {
          status: 500
        });
      }
    }

    // Browser preview using sample data
    if (request.method === "GET" && url.pathname === "/preview") {
      try {
        const previewHtml = await buildHtml(env, {
          shopName: "Example Creator Shop",
          username: "ExampleSupporter",
          message: "Loving the merch! Keep up the great work.",
          products: [
            {
              name: "Example T-Shirt",
              variant: "Black, Large",
              quantity: 2,
              image: null
            },
            {
              name: "Example Hoodie",
              variant: "Purple, Medium",
              quantity: 1,
              image: null
            }
          ]
        });

        return new Response(previewHtml, {
          headers: {
            "Content-Type": "text/html; charset=UTF-8",
            "Cache-Control": "no-store"
          }
        });
      } catch {
        return new Response("Unable to load HTML template", {
          status: 500
        });
      }
    }

    // Webhook endpoint
    if (request.method !== "POST" || url.pathname !== "/webhook") {
      return new Response("Not found", { status: 404 });
    }

    if (
      !env.DISCORD_WEBHOOK_URL ||
      !env.FOURTHWALL_WEBHOOK_SECRET
    ) {
      return new Response("Server configuration error", {
        status: 500
      });
    }

    try {
      const rawBody = await request.text();

      if (rawBody.length > 1000000) {
        return new Response("Payload too large", { status: 413 });
      }

      // Verify Fourthwall signature
      const receivedSignature = request.headers.get(
        "X-Fourthwall-Hmac-SHA256"
      );

      if (!receivedSignature) {
        return new Response("Missing signature", { status: 401 });
      }

      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(env.FOURTHWALL_WEBHOOK_SECRET),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );

      const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        encoder.encode(rawBody)
      );

      const expectedSignature = btoa(
        String.fromCharCode(...new Uint8Array(signature))
      );

      if (!safeCompare(receivedSignature, expectedSignature)) {
        return new Response("Invalid signature", { status: 401 });
      }

      const event = JSON.parse(rawBody);

      if (event.type !== "ORDER_PLACED" || !event.data) {
        return new Response("Unsupported event", { status: 400 });
      }

      const order = event.data;

      // Fourthwall API authentication
      let apiHeaders = null;

      if (
        env.FOURTHWALL_API_USERNAME &&
        env.FOURTHWALL_API_PASSWORD
      ) {
        const credentials = btoa(
          `${env.FOURTHWALL_API_USERNAME}:${env.FOURTHWALL_API_PASSWORD}`
        );

        apiHeaders = {
          Authorization: `Basic ${credentials}`,
          Accept: "application/json"
        };
      }

      // Retrieve shop name
      let shopName = "Fourthwall";

      if (apiHeaders) {
        try {
          const shopResponse = await fetch(SHOP_API, {
            headers: apiHeaders,
            signal: AbortSignal.timeout(6000)
          });

          if (shopResponse.ok) {
            const shopDetails = await shopResponse.json();

            const name =
              shopDetails.name ||
              shopDetails.shop?.name ||
              shopDetails.displayName ||
              shopDetails.shop?.displayName;

            if (name) {
              shopName = cleanText(name, 150);
            }
          }
        } catch {
          // Shop lookup failure won't prevent notification
        }
      }

      // Extract approved supporter information
      const username = cleanText(
        order.username || "Anonymous supporter",
        100
      );

      const supporterMessage = cleanText(
        order.message || "",
        1000
      );

      const offers = Array.isArray(order.offers)
        ? order.offers
        : [];

      // Retrieve product information and images
      const products = await Promise.all(
        offers.map(async (item) => {
          const variant = item.variant || {};

          const product = {
            name: cleanText(item.name || "Merchandise", 256),
            variant: cleanText(
              variant.attributes?.description ||
              variant.name ||
              "",
              200
            ),
            quantity: Math.max(
              1,
              Number(variant.quantity) || 1
            ),
            image: null
          };

          if (!item.id || !apiHeaders) {
            return product;
          }

          try {
            const response = await fetch(
              PRODUCT_API + encodeURIComponent(item.id),
              {
                headers: apiHeaders,
                signal: AbortSignal.timeout(6000)
              }
            );

            if (!response.ok) {
              return product;
            }

            const details = await response.json();

            const matchingVariant = (
              details.variants || []
            ).find(v => v.id === variant.id);

            const image =
              matchingVariant?.images?.[0]?.transformedUrl ||
              matchingVariant?.images?.[0]?.url ||
              details.images?.[0]?.transformedUrl ||
              details.images?.[0]?.url ||
              details.thumbnailImage?.transformedUrl ||
              details.thumbnailImage?.url;

            if (
              typeof image === "string" &&
              image.startsWith("https://")
            ) {
              product.image = image;
            }

            if (details.name) {
              product.name = cleanText(details.name, 256);
            }

          } catch {
            // Product lookup failure won't prevent notification
          }

          return product;
        })
      );

      // Populate the HTML template with actual webhook data
      const notificationHtml = await buildHtml(env, {
        shopName,
        username,
        message: supporterMessage,
        products
      });
      
      // Generate and send the PNG notification
      // Existing Discord embeds remain active during testing.
      try {
        // Give relative image paths in the HTML a proper base URL.
        const screenshotHtml = notificationHtml.replace(
          /<head>/i,
          `<head><base href="${url.origin}/">`
        );

        const screenshot = await env.BROWSER.quickAction("screenshot", {
          html: screenshotHtml,
          selector: ".notification",
          viewport: {
            width: 1000,
            height: 1400
          },
          screenshotOptions: {
            fullPage: false,
            type: "png"
          },
          waitForSelector: {
            selector: ".notification",
            visible: true,
            timeout: 10000
          },
          waitForTimeout: 1500
        });

        if (screenshot.ok) {
          const pngBytes = await screenshot.arrayBuffer();

          const form = new FormData();

          form.set("payload_json", JSON.stringify({
            embeds: [{
              color: DISCORD_PURPLE,
              image: {
                url: "attachment://purchase-notification.png"
              }
            }],
            attachments: [{
              id: 0,
              filename: "purchase-notification.png"
            }],
            allowed_mentions: {
              parse: []
            }
          }));

          form.set(
            "files[0]",
            new Blob([pngBytes], { type: "image/png" }),
            "purchase-notification.png"
          );

          await fetch(env.DISCORD_WEBHOOK_URL, {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(15000)
          });
        }

      } catch {
        // PNG failure won't interrupt the existing Discord notifications.
      }

      // Main Discord supporter announcement
      const mainEmbed = {
        title: event.testMode
          ? "[TEST] A New Supporter!"
          : "A New Supporter!",
        description:
          `**${escapeDiscord(username)}**` +
          (supporterMessage
            ? `\n\n> ${escapeDiscord(supporterMessage)}`
            : ""),
        color: DISCORD_PURPLE,
        footer: {
          text: `${shopName} • THANK YOU FOR THE SUPPORT!`
        }
      };

      // Individual product embeds
      const productEmbeds = products.map(product => {
        const embed = {
          title: product.name,
          description:
            (product.variant
              ? `**${escapeDiscord(product.variant)}**\n`
              : "") +
            `Quantity: **${product.quantity}**`,
          color: DISCORD_PURPLE
        };

        if (product.image) {
          embed.image = {
            url: product.image
          };
        }

        return embed;
      });

      // Discord maximum: 10 embeds per message
      const batches = [
        {
          embeds: [
            mainEmbed,
            ...productEmbeds.slice(0, 9)
          ]
        }
      ];

      for (let i = 9; i < productEmbeds.length; i += 10) {
        batches.push({
          embeds: productEmbeds.slice(i, i + 10)
        });
      }

      // Deliver existing Discord notifications
      for (const batch of batches) {
        const discordResponse = await fetch(
          env.DISCORD_WEBHOOK_URL,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              ...batch,
              allowed_mentions: {
                parse: []
              }
            }),
            signal: AbortSignal.timeout(8000)
          }
        );

        if (!discordResponse.ok) {
          return new Response("Discord delivery failed", {
            status: 502
          });
        }
      }

      // Return populated HTML for inspection
      return new Response(notificationHtml, {
        headers: {
          "Content-Type": "text/html; charset=UTF-8",
          "Cache-Control": "no-store"
        }
      });

    } catch {
      return new Response("Webhook processing failed", {
        status: 500
      });
    }
  }
};

// Load HTML template from Cloudflare Static Assets
async function buildHtml(env, data) {
  const response = await env.ASSETS.fetch(
    "https://assets.local/notification.html"
  );

  if (!response.ok) {
    throw new Error("HTML template could not be loaded");
  }

  let html = await response.text();

  const productCards = data.products.map(product => {
    const image = product.image
      ? `<img class="product-image" src="${escapeHtml(product.image)}" alt="${escapeHtml(product.name)}">`
      : `<div class="product-image placeholder">PRODUCT</div>`;

    const variant = product.variant
      ? `<p class="product-variant">${escapeHtml(product.variant)}</p>`
      : "";

    return `
      <div class="product">
        ${image}
        <div class="product-info">
          <h3 class="product-name">${escapeHtml(product.name)}</h3>
          ${variant}
          <span class="product-quantity">QTY: ${product.quantity}</span>
        </div>
      </div>
    `;
  }).join("");

  html = html
    .replaceAll("{{SHOP_NAME}}", escapeHtml(data.shopName))
    .replaceAll("{{USERNAME}}", escapeHtml(data.username))
    .replaceAll("{{MESSAGE}}", escapeHtml(data.message))
    .replace("{{PRODUCT_CARDS}}", productCards);

  return html;
}

// HTML escaping protects the template from user-supplied markup
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Remove control characters and limit displayed text
function cleanText(value, limit) {
  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, limit);
}

// Prevent user text from creating unwanted Discord formatting
function escapeDiscord(value) {
  return value
    .replace(/([\\`*_{}[\]()#+\-.!|>~])/g, "\\$1")
    .replace(/@/g, "@\u200B");
}

// Constant-time signature comparison
function safeCompare(a, b) {
  if (a.length !== b.length) return false;

  let result = 0;

  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return result === 0;
}
