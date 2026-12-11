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

      // Retrieve shop name.
      // If this lookup fails, Discord delivery continues normally.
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

      // Only extract approved supporter information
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

      // Retrieve product images from Fourthwall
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

            // Match the exact purchased variant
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

            // Prefer current product name from Fourthwall
            if (details.name) {
              product.name = cleanText(details.name, 256);
            }

          } catch {
            // Product lookup failure won't prevent notification
          }

          return product;
        })
      );

      // Main supporter announcement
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

      // Discord permits a maximum of 10 embeds per message.
      const batches = [
        {
          embeds: [
            mainEmbed,
            ...productEmbeds.slice(0, 9)
          ]
        }
      ];

      // Additional products are sent in subsequent messages.
      for (let i = 9; i < productEmbeds.length; i += 10) {
        batches.push({
          embeds: productEmbeds.slice(i, i + 10)
        });
      }

      // Deliver notifications to Discord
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

      return Response.json({
        success: true,
        shopName,
        productsProcessed: products.length
      });

    } catch {
      return new Response("Webhook processing failed", {
        status: 500
      });
    }
  }
};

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
