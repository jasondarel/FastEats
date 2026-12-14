import envInit from "../config/envInit.js";
envInit();
import axios from "axios";
import camelize from "camelize";
import pool from "../config/dbInit.js";
import {
  cancelOrderFromWebhookService,
  cancelOrderService,
  createOrderDeliveringJobService,
  createOrderCompletedJobService,
  createOrderService,
  deleteOrderService,
  getOrderByIdService,
  getOrdersByRestaurantIdService,
  getSnapTokenService,
  getUserOrdersService,
  pendingOrderService,
  saveSnapTokenService,
  updateOrderStatusService,
  createCartService,
  deleteCartExceptionService,
  createCartItemService,
  deleteCartItemServiceByMenuId,
  getCartsService,
  getCartService,
  getCartServiceByRestaurantId,
  getCartItemsService,
  deleteUserCartService,
  createOrderItemService,
  getAllOrdersWithItemsService,
  getOrderItemsByOrderIdService,
  getAllOrderWithItemsByOrderIdService,
  createPaymentCreateOrderJobService,
  createPaymentSettledOrderJobService,
  getOrderByIdempotencyKeyService,
  updateCartItemQuantityServiceByMenuId,
  getCartItemServiceByMenuId,
  getOrdersBySellerIdService,
  createOrderAddsOnCategoryService,
  createOrderAddsOnItemService,
  getOrderAddsOnCategoryService,
  getOrderAddsOnItemService,
  createCartAddsOnCategoryService,
  createCartAddsOnItemService,
  getCartAddsOnCategoryService,
  getCartAddsOnItemService,
  getSellerSummaryService,
  getSellerOrderSummaryService,
  getInternalSellerOrderStatsService,
  getInternalSellerOrdersService,
} from "../service/orderService.js";
import crypto from "crypto";
import {
  createTransactionService,
  getTransactionByOrderIdService,
} from "../service/transactionService.js";
import logger from "../config/loggerInit.js";
import { responseSuccess, responseError } from "../util/responseUtil.js";
import { getOrderDetailsInformation } from "../util/orderUtil.js";
import {
  getMenuInformation,
  getRestaurantInformation,
  getUserInformation,
} from "../../../packages/shared/apiService.js";
import { getRedisClient } from "../config/redisInit.js";

const GLOBAL_SERVICE_URL = process.env.GLOBAL_SERVICE_URL;
const CLIENT_URL = process.env.CLIENT_URL;
const internalAPIKey = process.env.INTERNAL_API_KEY;

const DEFAULT_TAX = 2000;
const ORDER_EXPIRY_SECONDS = 30 * 60;
const SOCKET_EVENTS_CHANNEL =
  process.env.SOCKET_EVENTS_CHANNEL || "fasteats:order:events";

const armOrderExpiry = async (orderId, status = "pending") => {
  try {
    const redisClient = getRedisClient();
    if (!redisClient) {
      logger.warn(
        `⏳ Redis client unavailable; skipping expiry TTL for order ${orderId}`
      );
      return;
    }

    await redisClient.set(
      `order:${orderId}`,
      JSON.stringify({ order_id: orderId, status }),
      "EX",
      ORDER_EXPIRY_SECONDS
    );
  } catch (error) {
    logger.error(`❌ Failed to set expiry TTL for order ${orderId}:`, error);
  }
};

const disarmOrderExpiry = async (orderId) => {
  try {
    const redisClient = getRedisClient();
    if (!redisClient) return;

    await redisClient.del(`order:${orderId}`);
  } catch (error) {
    logger.error(`❌ Failed to delete expiry TTL for order ${orderId}:`, error);
  }
};

const parseJsonArrayField = (rawValue) => {
  if (Array.isArray(rawValue)) return rawValue;
  if (typeof rawValue !== "string" || !rawValue.trim()) return [];
  try {
    const parsed = JSON.parse(rawValue);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const publishOrderStatusChanged = async (order) => {
  try {
    const redisClient = getRedisClient();
    if (!redisClient) {
      logger.warn(
        `⏳ Redis client unavailable; skipping status event for order ${order.order_id}`
      );
      return;
    }

    await redisClient.publish(
      SOCKET_EVENTS_CHANNEL,
      JSON.stringify({
        room: `order:${order.order_id}`,
        event: "order.status_changed",
        data: {
          order_id: order.order_id,
          status: order.status,
          updated_at: order.updated_at,
        },
      })
    );
  } catch (error) {
    logger.error(
      `❌ Failed to publish status change for order ${order.order_id}:`,
      error
    );
  }
};

const getIdempotencyKey = (req) => {
  const headerKey = req.headers["idempotency-key"];
  if (typeof headerKey !== "string") return null;

  const trimmed = headerKey.trim();
  return trimmed ? trimmed.slice(0, 100) : null;
};

const getShippingFromBody = (body = {}) => {
  const shipping = {
    province: body.shipping_province ?? body.shippingProvince ?? null,
    city: body.shipping_city ?? body.shippingCity ?? null,
    district: body.shipping_district ?? body.shippingDistrict ?? null,
    village: body.shipping_village ?? body.shippingVillage ?? null,
    address: body.shipping_address ?? body.shippingAddress ?? null,
    phone: body.shipping_phone ?? body.shippingPhone ?? null,
    name:
      body.shipping_name ??
      body.shippingName ??
      body.shipping_full_name ??
      body.fullName ??
      null,
  };

  const isComplete = Object.values(shipping).every(
    (value) => typeof value === "string" && value.trim().length > 0
  );

  return { shipping, isComplete };
};

const buildPaymentPayload = ({ userId, shipping, itemPrice, tax }) => {
  const resolvedItemPrice = Math.max(Number(itemPrice) || 0, 0);
  const resolvedTax = Number.isFinite(Number(tax))
    ? Number(tax)
    : DEFAULT_TAX;

  return {
    user_id: userId,
    shipping,
    item_price: resolvedItemPrice,
    tax: resolvedTax,
    gross_amount: Math.round(resolvedItemPrice + resolvedTax),
  };
};

const respondWithExistingOrder = (res, existingOrder) =>
  responseSuccess(
    res,
    200,
    "Order already exists for this Idempotency-Key",
    "order",
    { ...existingOrder, idempotent: true }
  );

export const createOrderController = async (req, res) => {
  logger.info("CREATE ORDER CONTROLLER");
  const client = await pool.connect();
  try {
    const userId = req.user?.userId;
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      logger.warn("Unauthorized access attempt", { userId });
      client.release();
      return responseError(res, 401, "Unauthorized: Missing or invalid token");
    }

    const token = authHeader.split(" ")[1];
    const idempotencyKey = getIdempotencyKey(req);

    if (idempotencyKey) {
      const existingOrder = await getOrderByIdempotencyKeyService(
        idempotencyKey,
        userId
      );
      if (existingOrder) {
        logger.info(
          `♻️ Returning existing order ${existingOrder.order_id} for Idempotency-Key`
        );
        client.release();
        return respondWithExistingOrder(res, existingOrder);
      }
    }

    const orderReq = req.body;
    const addsOnData = JSON.parse(orderReq.addsOnData || "[]");
    orderReq.orderType = "CHECKOUT";

    if (!orderReq.menuId || !orderReq.quantity) {
      logger.warn("Order creation failed: Missing required fields", { userId });
      client.release();
      return responseError(res, 400, "Missing required fields");
    }

    if (isNaN(orderReq.menuId)) {
      logger.warn("Invalid menuId received", {
        menuId: orderReq.menuId,
        userId,
      });
      client.release();
      return responseError(res, 400, "Invalid menuId");
    }

    orderReq.userId = userId;
    orderReq.idempotencyKey = idempotencyKey;
    const { shipping, isComplete: hasShipping } = getShippingFromBody(orderReq);

    let menuResponse;
    try {
      logger.info("Fetching menu data", { menuId: orderReq.menuId });
      menuResponse = await axios.get(
        `${GLOBAL_SERVICE_URL}/restaurant/menu-by-Id/${orderReq.menuId}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
        }
      );
    } catch (error) {
      logger.error("Failed to fetch menu data", {
        menuId: orderReq.menuId,
        error: error.message,
      });
      client.release();
      return responseError(res, 500, "Failed to fetch menu data");
    }

    let restaurantResponse;
    try {
      const restaurantId = menuResponse.data.menu.restaurant_id;
      logger.info("Fetching restaurant data", { restaurantId });

      restaurantResponse = await axios.get(
        `${GLOBAL_SERVICE_URL}/restaurant/restaurant/${restaurantId}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
        }
      );
    } catch (error) {
      logger.error("Failed to fetch restaurant data", { error: error.message });
      client.release();
      return responseError(res, 500, "Failed to fetch restaurant data");
    }

    orderReq.restaurantId = restaurantResponse.data.restaurant.restaurant_id;

    if (restaurantResponse.data.restaurant.owner_id === userId) {
      logger.warn("User attempted to order from their own restaurant", {
        userId,
        restaurantId: orderReq.restaurantId,
      });
      client.release();
      return responseError(
        res,
        403,
        "You cannot order from your own restaurant"
      );
    }

    orderReq.restaurantName =
      restaurantResponse.data.restaurant.restaurant_name;
    orderReq.restaurantProvince =
      restaurantResponse.data.restaurant.restaurant_province;
    orderReq.restaurantCity =
      restaurantResponse.data.restaurant.restaurant_city;
    orderReq.restaurantDistrict =
      restaurantResponse.data.restaurant.restaurant_district;
    orderReq.restaurantVillage =
      restaurantResponse.data.restaurant.restaurant_village;
    orderReq.sellerId = restaurantResponse.data.restaurant.owner_id;
    orderReq.restaurantAddress =
      restaurantResponse.data.restaurant.restaurant_address;
    orderReq.restaurantImage =
      restaurantResponse.data.restaurant.restaurant_image;
    orderReq.menuName = menuResponse.data.menu.menu_name;
    orderReq.menuDescription = menuResponse.data.menu.menu_description;
    orderReq.menuPrice = menuResponse.data.menu.menu_price;
    orderReq.menuImage = menuResponse.data.menu.menu_image;
    orderReq.menuCategory = menuResponse.data.menu.menu_category;

    const tax = Number.isFinite(Number(orderReq.tax))
      ? Number(orderReq.tax)
      : DEFAULT_TAX;
    const addOnsTotal = Object.values(addsOnData || {}).reduce(
      (sum, value) => {
        if (Array.isArray(value)) {
          return (
            sum +
            value.reduce(
              (itemSum, item) => itemSum + Number(item?.item_price || 0),
              0
            )
          );
        }
        if (value && typeof value === "object") {
          return sum + Number(value.item_price || 0);
        }
        return sum;
      },
      0
    );
    const fallbackItemPrice =
      Number(orderReq.menuPrice || 0) * Number(orderReq.quantity || 0) +
      addOnsTotal;
    const itemPrice = Number(
      orderReq.itemPrice ?? orderReq.item_price ?? fallbackItemPrice
    );

    try {
      await client.query("BEGIN");

      logger.info("Inserting order into database", {
        userId,
        restaurantId: orderReq.restaurantId,
      });
      const order = await createOrderService(client, orderReq);

      if (!order) {
        logger.error("Failed to create order", { userId });
        await client.query("ROLLBACK");
        client.release();
        return responseError(res, 500, "Failed to create order");
      }
      logger.info("Creating order item", {
        orderId: order.order_id,
        menuId: orderReq.menuId,
        quantity: orderReq.quantity,
      });

      const orderItem = await createOrderItemService(
        client,
        order.order_id,
        orderReq
      );

      if (!orderItem) {
        logger.error("Failed to create order item", {
          orderId: order.order_id,
          menuId: orderReq.menuId,
        });
        await client.query("ROLLBACK");
        client.release();
        return responseError(res, 500, "Failed to create order item");
      }

      if (addsOnData) {
        try {
          for (const [key, value] of Object.entries(addsOnData)) {
            if (Array.isArray(value)) {
              const addOnItemCategory = await createOrderAddsOnCategoryService(
                client,
                {
                  orderItemId: orderItem.order_item_id,
                  categoryName: key,
                  maxSelectable: value[0].max_selectable,
                  isRequired: value[0].is_required || false,
                }
              );

              if (!addOnItemCategory) {
                logger.error(
                  "Failed to create add-on category for order item",
                  {
                    orderItemId: orderItem.order_item_id,
                    categoryName: key,
                  }
                );
                throw new Error(`Failed to create add-on category: ${key}`);
              }

              for (const item of value) {
                const addOnItem = await createOrderAddsOnItemService(client, {
                  addsOnName: item.item_name,
                  addsOnPrice: item.item_price,
                  categoryId: addOnItemCategory.category_id,
                });

                if (!addOnItem) {
                  logger.error("Failed to create add-on item for order item", {
                    orderItemId: orderItem.order_item_id,
                    addsOnName: item.item_name,
                  });
                  throw new Error(
                    `Failed to create add-on item: ${item.item_name}`
                  );
                }
              }
            } else if (value !== null) {
              const addOnItemCategory = await createOrderAddsOnCategoryService(
                client,
                {
                  orderItemId: orderItem.order_item_id,
                  categoryName: key,
                  maxSelectable: value.max_selectable || 1,
                  isRequired: value.is_required || false,
                }
              );

              if (!addOnItemCategory) {
                logger.error(
                  "Failed to create add-on category for order item",
                  {
                    orderItemId: orderItem.order_item_id,
                    categoryName: key,
                  }
                );
                throw new Error(`Failed to create add-on category: ${key}`);
              }

              const addOnItem = await createOrderAddsOnItemService(client, {
                addsOnName: value.item_name,
                addsOnPrice: value.item_price,
                categoryId: addOnItemCategory.category_id,
              });

              if (!addOnItem) {
                logger.error("Failed to create add-on item for order item", {
                  orderItemId: orderItem.order_item_id,
                  addsOnName: value.item_name,
                });
                throw new Error(
                  `Failed to create add-on item: ${value.item_name}`
                );
              }
            }
          }
        } catch (addOnError) {
          logger.error("Error creating add-ons", { error: addOnError.message });
          await client.query("ROLLBACK");
          client.release();
          return responseError(
            res,
            500,
            `Failed to create add-ons: ${addOnError.message}`
          );
        }
      }

      let paymentJob = null;
      if (hasShipping) {
        paymentJob = await createPaymentCreateOrderJobService(
          client,
          order.order_id,
          buildPaymentPayload({ userId, shipping, itemPrice, tax })
        );
      } else {
        logger.warn(
          `Order ${order.order_id} created without shipping data; payment.create job not queued`
        );
      }

      await client.query("COMMIT");
      logger.info("Order and order item created successfully", {
        orderId: order.order_id,
        userId,
        paymentJobId: paymentJob?.id ?? null,
      });

      client.release();
      await armOrderExpiry(order.order_id);
      return responseSuccess(
        res,
        paymentJob ? 202 : 201,
        paymentJob
          ? "Order accepted for payment processing"
          : "Order created successfully",
        "order",
        {
          ...order,
          items: orderItem ? [orderItem] : [],
        }
      );
    } catch (error) {
      await client.query("ROLLBACK");
      client.release();

      if (error.code === "23505" && idempotencyKey) {
        const existingOrder = await getOrderByIdempotencyKeyService(
          idempotencyKey,
          userId
        );
        if (existingOrder) {
          logger.info(
            `♻️ Idempotency conflict resolved to order ${existingOrder.order_id}`
          );
          return respondWithExistingOrder(res, existingOrder);
        }
      }

      logger.error("Database error while creating order", {
        error: error.message,
      });
      return responseError(res, 500, "Database error while creating order");
    }
  } catch (error) {
    logger.error("Internal server error", { error: error.message });
    return responseError(res, 500, "Internal server error");
  }
};

export const getOrdersController = async (req, res) => {
  logger.info("GET ORDERS CONTROLLER");
  try {
    const { userId } = req.user;
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      logger.error("Unauthorized: Missing or invalid token");
      return responseError(res, 401, "Unauthorized: Missing or invalid token");
    }

    const token = authHeader.split(" ")[1];

    logger.info("Fetching orders from database...");
    const orders = await getUserOrdersService(userId);

    if (!orders || orders.length === 0) {
      logger.warn("No orders found for user:", userId);
      return responseSuccess(res, 200, "No orders found", "orders", []);
    }

    logger.info("Fetching menu data for orders...");
    const ordersWithMenu = await Promise.allSettled(
      orders.map(async (order) => {
        try {
          const { data: menuData } = await axios.get(
            `${GLOBAL_SERVICE_URL}/restaurant/menu-by-id/${order.menu_id}`,
            {
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
            }
          );

          return {
            ...order,
            menu: menuData.menu,
            total_price: order.item_quantity * menuData.menu.menu_price,
          };
        } catch (menuError) {
          logger.error(
            `Failed to fetch menu data for menu_id ${order.menu_id}:`,
            menuError.message
          );
          return {
            ...order,
            menu: null,
            total_price: null,
          };
        }
      })
    );

    logger.info("Orders fetched successfully");
    return responseSuccess(
      res,
      200,
      "Orders fetched successfully",
      "orders",
      ordersWithMenu.map((result) => result.value || result.reason)
    );
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const getAllOrdersWithItemsController = async (req, res) => {
  logger.info("GET ALL ORDERS WITH ITEMS CONTROLLER");
  const { userId, role } = req.user;
  try {
    const orders = await getAllOrdersWithItemsService({ userId });
    return responseSuccess(
      res,
      200,
      "Orders fetched successfully",
      "data",
      orders
    );
  } catch (error) {
    logger.error("Error fetching orders:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const getOrderWithItemsByOrderIdController = async (req, res) => {
  logger.info("GET ORDER WITH ITEMS BY ORDER ID CONTROLLER");
  const { order_id } = req.params;
  const { userId, role } = req.user;

  try {
    const order = await getAllOrderWithItemsByOrderIdService(order_id);
    if (!order) {
      logger.warn("Order not found:", order_id);
      return responseError(res, 404, "Order not found");
    }

    if (role !== "internal_service") {
      const isBuyerOwner = role === "user" && order.user_id === userId;
      const isSellerOwner = role === "seller" && order.seller_id === userId;
      if (!isBuyerOwner && !isSellerOwner) {
        logger.warn(`Unauthorized access attempt by ${role} ${userId} on order ${order_id}`);
        return responseError(res, 403, "You are not authorized to view this order");
      }
    }

    let totalAddonPrice = 0;
    let allAddons = [];

    if (order.items && order.items.length > 0) {
      for (const item of order.items) {
        logger.info(`Processing addons for item: ${item.order_item_id}`);

        const orderItemAddsOnCategory = await getOrderAddsOnCategoryService(
          item.order_item_id
        );
        logger.info(
          `Addon categories found: ${orderItemAddsOnCategory?.length || 0}`
        );

        item.addons = [];

        if (orderItemAddsOnCategory && orderItemAddsOnCategory.length > 0) {
          for (const category of orderItemAddsOnCategory) {
            const addOnItems = await getOrderAddsOnItemService(
              category.category_id
            );

            if (addOnItems && addOnItems.length > 0) {
              const categoryAddons = addOnItems.map((addon) => {
                const price =
                  parseFloat(addon.adds_on_price) * item.item_quantity || 0;
                const quantity = addon.quantity || 1;
                const itemTotal = price * quantity;
                const addonDetail = {
                  addon_id: addon.adds_on_id,
                  addon_name: addon.adds_on_name,
                  addon_price: price,
                  quantity: quantity,
                  total_price: itemTotal,
                  category_id: category.category_id,
                  category_name: category.category_name,
                  order_item_id: item.order_item_id,
                };

                totalAddonPrice += itemTotal;
                return addonDetail;
              });

              item.addons.push({
                category_id: category.category_id,
                category_name: category.category_name,
                addons: categoryAddons,
              });

              allAddons.push(...categoryAddons);
            }
          }
        }
      }
    }

    const orderWithAddons = {
      ...order,
      addon_price: totalAddonPrice,
      total_addons: allAddons.length,
      addon_summary: allAddons,
    };

    logger.info("Fetching menu data for order items...");
    return responseSuccess(
      res,
      200,
      "Order fetched successfully",
      "order",
      orderWithAddons
    );
  } catch (err) {
    logger.error("Error fetching order with items:", err);
    return responseError(res, 500, "Internal server error");
  }
};

export const getCartController = async (req, res) => {
  logger.info("GET CART CONTROLLER");
  const { userId } = req.user;

  try {
    logger.info("Fetching carts from database...");
    const carts = await getCartsService(userId);

    if (!carts || carts.length === 0) {
      logger.warn("Cart is empty for user:", userId);
      return responseSuccess(res, 200, "Carts is Empty", "cart", []);
    }

    logger.info("Fetching menu data for carts...");
    return responseSuccess(
      res,
      200,
      "Carts fetched successfully",
      "cart",
      carts
    );
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const createCartController = async (req, res) => {
  logger.info("CREATE CART CONTROLLER");
  try {
    const { userId, role } = req.user;
    const { restaurantId } = req.body;

    if (role !== "user") {
      logger.warn("Unauthorized access attempt");
      return responseError(res, 403, "You are not authorized to create a cart");
    }

    if (!restaurantId) {
      return responseError(res, 400, "restaurantId are required");
    }

    logger.info(
      `Clearing previous carts for user ${userId} and restaurant ${restaurantId}...`
    );
    await deleteCartExceptionService(userId, restaurantId);
    logger.info("Previous cart cleared successfully");

    logger.info(
      `Creating cart for user ${userId} and restaurant ${restaurantId}...`
    );
    const cartItem = await createCartService(userId, restaurantId);
    if (!cartItem) {
      const existingCart = await getCartServiceByRestaurantId(
        userId,
        restaurantId
      );
      if (!existingCart) {
        logger.error("Failed to create cart");
        return responseError(res, 500, "Failed to create cart");
      }
      logger.info("Cart already exists, using existing cart");
      return responseSuccess(
        res,
        200,
        "Cart already exists",
        "cartItem",
        existingCart
      );
    }
    logger.info(`Cart created: ${cartItem?.cart_id}...`);

    return responseSuccess(
      res,
      201,
      "Add cart successfully",
      "cartItem",
      cartItem
    );
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const deleteCartController = async (req, res) => {
  logger.info("DELETE CART CONTROLLER");
  const { userId, role } = req.user;
  const { restaurant_id } = req.params;
  try {
    if (role !== "user") {
      logger.warn("Unauthorized access attempt");
      return responseError(res, 403, "You are not authorized to delete a cart");
    }

    if (!restaurant_id) {
      logger.warn("Restaurant ID is required");
      return responseError(res, 400, "restaurant_id are required");
    }

    logger.info(
      `Deleting cart for user ${userId} and restaurant ${restaurant_id}...`
    );
    const deletedCart = await deleteCartExceptionService(userId, restaurant_id);
    if (!deletedCart) {
      logger.warn("Cart not found for user:", userId);
      return responseError(res, 404, "Cart not found");
    }
    logger.info(`Cart deleted: ${deletedCart?.cart_id}...`);
    return responseSuccess(res, 200, "Cart deleted successfully");
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const updateCartItemQuantityController = async (req, res) => {
  logger.info("UPDATE CART ITEM QUANTITY CONTROLLER");
  try {
    const { userId, role } = req.user;
    const { menu_id } = req.params;
    const { quantity } = req.body;

    if (role !== "user") {
      logger.warn("Unauthorized access attempt");
      return responseError(
        res,
        403,
        "You are not authorized to update a cart item"
      );
    }

    if (!menu_id || !quantity) {
      return responseError(res, 400, "menu_id and quantity are required");
    }

    logger.info(
      `Updating cart item for user ${userId} and menu id ${menu_id} with quantity ${quantity}...`
    );
    const updatedCartItem = await updateCartItemQuantityServiceByMenuId(
      menu_id,
      quantity
    );

    if (!updatedCartItem) {
      logger.warn(`Cart item ${menu_id} not found`);
      return responseError(res, 404, "Cart item not found");
    }

    logger.info(`Cart item updated: ${updatedCartItem?.cart_item_id}...`);

    return responseSuccess(
      res,
      200,
      "Cart item updated successfully",
      "cartItem",
      updatedCartItem
    );
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const createCartItemController = async (req, res) => {
  logger.info("CREATE CART ITEM CONTROLLER");
  const client = await pool.connect();
  try {
    const { userId, role } = req.user;
    const { cartId, menuId, quantity, note, addsOn } = req.body;
    const addsOnParsed = addsOn ? JSON.parse(addsOn) : null;
    let addsOnData = {};
    if (addsOnParsed) {
      addsOnData = Object.fromEntries(
        Object.entries(addsOnParsed).filter(
          ([_, value]) =>
            value != null && !(Array.isArray(value) && value.length === 0)
        )
      );
    }
    const addsOnDataString = JSON.stringify(addsOnData) || null;
    const withAddOns = Object.keys(addsOnData).length > 0 ? true : false;
    if (role !== "user") {
      logger.warn("Unauthorized access attempt");
      client.release();
      return responseError(res, 403, "You are not authorized to create a cart");
    }

    const cart = await getCartService(cartId, userId);
    if (!cart) {
      logger.warn("Cart not found for user:", userId);
      client.release();
      return responseError(res, 404, "Cart not found");
    }

    if (cart.user_id !== userId) {
      logger.warn("Unauthorized access attempt to cart", { userId, cartId });
      client.release();
      return responseError(
        res,
        403,
        "You are not authorized to create a cart item"
      );
    }

    if (!cartId || !menuId || !quantity) {
      client.release();
      return responseError(
        res,
        400,
        "cartId, menuId, and quantity are required"
      );
    }
    const existedCartItem = await getCartItemServiceByMenuId(
      cartId,
      menuId,
      withAddOns,
      addsOnDataString
    );

    if (existedCartItem) {
      logger.warn("Cart item already exists", {
        userId,
        cartId,
        menuId,
      });
      const updatedQuantity =
        Number(existedCartItem.quantity) + Number(quantity);
      const updatedCartItem = await updateCartItemQuantityServiceByMenuId(
        client,
        menuId,
        updatedQuantity,
        withAddOns,
        addsOnDataString
      );
      logger.info("Cart item quantity updated successfully");
      client.release();
      return responseSuccess(
        res,
        200,
        "Cart item already exists, quantity updated",
        "cartItem",
        updatedCartItem
      );
    }

    try {
      await client.query("BEGIN");

      logger.info(
        `Creating cart item for user ${userId} and cart ${cartId}...`
      );
      const cartItem = await createCartItemService(
        client,
        cartId,
        menuId,
        quantity,
        withAddOns,
        addsOnDataString
      );
      logger.info(`Cart item created: ${cartItem?.cart_item_id}...`);

      if (!cartItem) {
        logger.error("Failed to create cart item", { userId, cartId, menuId });
        await client.query("ROLLBACK");
        client.release();
        return responseError(res, 500, "Failed to create cart item");
      }

      if (addsOnData) {
        try {
          for (const [key, value] of Object.entries(addsOnData)) {
            if (Array.isArray(value)) {
              const addOnItemCategory = await createCartAddsOnCategoryService(
                client,
                {
                  cartItemId: cartItem.cart_item_id,
                  categoryName: key,
                  maxSelectable: value[0].max_selectable,
                  isRequired: value[0].is_required || false,
                }
              );

              if (!addOnItemCategory) {
                logger.error("Failed to create add-on category for cart item", {
                  cartItemId: cartItem.cart_item_id,
                  categoryName: key,
                });
                throw new Error(`Failed to create add-on category: ${key}`);
              }

              for (const item of value) {
                const addOnItem = await createCartAddsOnItemService(client, {
                  addsOnName: item.item_name,
                  addsOnPrice: item.item_price,
                  categoryId: addOnItemCategory.category_id,
                });

                if (!addOnItem) {
                  logger.error("Failed to create add-on item for cart item", {
                    cartItemId: cartItem.cart_item_id,
                    addsOnName: item.item_name,
                  });
                  throw new Error(
                    `Failed to create add-on item: ${item.item_name}`
                  );
                }
              }
            } else if (value !== null) {
              const addOnItemCategory = await createCartAddsOnCategoryService(
                client,
                {
                  cartItemId: cartItem.cart_item_id,
                  categoryName: key,
                  maxSelectable: value.max_selectable || 1,
                  isRequired: value.is_required || false,
                }
              );

              if (!addOnItemCategory) {
                logger.error("Failed to create add-on category for cart item", {
                  cartItemId: cartItem.cart_item_id,
                  categoryName: key,
                });
                throw new Error(`Failed to create add-on category: ${key}`);
              }

              const addOnItem = await createCartAddsOnItemService(client, {
                addsOnName: value.item_name,
                addsOnPrice: value.item_price,
                categoryId: addOnItemCategory.category_id,
              });

              if (!addOnItem) {
                logger.error("Failed to create add-on item for cart item", {
                  cartItemId: cartItem.cart_item_id,
                  addsOnName: value.item_name,
                });
                throw new Error(
                  `Failed to create add-on item: ${value.item_name}`
                );
              }
            }
          }
        } catch (addOnError) {
          logger.error(
            "Error creating add-ons for cart item:",
            addOnError.message
          );
          await client.query("ROLLBACK");
          client.release();
          return responseError(
            res,
            500,
            `Failed to create add-ons: ${addOnError.message}`
          );
        }
      }

      await client.query("COMMIT");
      logger.info("Cart item and add-ons created successfully", {
        cartItemId: cartItem.cart_item_id,
        userId,
      });

      client.release();
      return responseSuccess(
        res,
        201,
        "Add cart item successfully",
        "cartItem",
        cartItem
      );
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Database error while creating cart item:", error);
      client.release();
      logger.error("Database error while creating cart item", {
        error: error.message,
      });
      return responseError(res, 500, "Database error while creating cart item");
    }
  } catch (error) {
    client.release();
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const deleteCartItemController = async (req, res) => {
  logger.info("DELETE CART ITEM CONTROLLER");
  try {
    const { userId, role } = req.user;
    const { menu_id } = req.params;
    const { cart_item_id } = req.body;

    if (role !== "user") {
      logger.warn("Unauthorized access attempt");
      return responseError(res, 403, "You are not authorized to create a cart");
    }

    if (!menu_id) {
      return responseError(res, 400, "menu_id are required");
    }

    logger.info(
      `Deleting cart item for user ${userId} and menu id ${menu_id}...`
    );
    const cartItem = await deleteCartItemServiceByMenuId(menu_id, cart_item_id);
    if (!cartItem) {
      logger.warn(`Cart item ${menu_id} not found`);
      return responseError(res, 404, "Cart item not found");
    }

    logger.info(`Cart item deleted: ${cartItem?.cart_item_id}...`);

    return responseSuccess(
      res,
      201,
      "Deleting cart item successfully",
      "cartItem",
      cartItem
    );
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const cancelOrderController = async (req, res) => {
  logger.info("CANCEL ORDER CONTROLLER");
  try {
    const { userId } = req.user;
    const order_id = req.params.order_id;

    if (!order_id || isNaN(order_id)) {
      logger.error("Invalid order_id provided");
      return responseError(res, 400, "Invalid order ID");
    }

    logger.info(`Fetching order ${order_id} from database...`);
    const order = await getOrderByIdService(order_id);

    if (!order) {
      logger.warn(`Order ${order_id} not found`);
      return responseError(res, 404, "Order not found");
    }

    if (order.user_id !== userId) {
      logger.warn(
        `Unauthorized access attempt by user ${userId} on order ${order_id}`
      );
      return responseError(
        res,
        403,
        "You are not authorized to cancel this order"
      );
    }

    if (order.status === "Cancelled") {
      logger.warn(`Order ${order_id} is already cancelled`);
      return responseError(res, 400, "Order is already cancelled");
    }

    if (!["Waiting", "Pending"].includes(order.status)) {
      logger.warn(
        `Order ${order_id} cannot be cancelled (Current status: ${order.status})`
      );
      return responseError(res, 400, "Order cannot be cancelled");
    }

    logger.info(`Cancelling order ${order_id}...`);
    const result = await cancelOrderService(order.order_id, "user_cancelled");

    if (!result) {
      const latestOrder = await getOrderByIdService(order_id);
      if (latestOrder?.status === "Cancelled") {
        return responseError(res, 400, "Order is already cancelled");
      }
      logger.warn(
        `Order ${order_id} could not be cancelled due to concurrent status change (Current status: ${latestOrder?.status})`
      );
      return responseError(res, 400, "Order cannot be cancelled");
    }

    await disarmOrderExpiry(result.order_id);
    await publishOrderStatusChanged(result);

    logger.info(`Order ${order_id} cancelled successfully`);
    return responseSuccess(res, 200, "Order cancelled successfully");
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const deliverOrderController = async (req, res) => {
  logger.info("DELIVER ORDER CONTROLLER");
  try {
    const { userId } = req.user;
    const order_id = req.params.order_id;
    const token = req.headers.authorization?.split(" ")[1];

    if (!order_id || isNaN(order_id)) {
      logger.error("Invalid order_id provided");
      return responseError(res, 400, "Invalid order ID");
    }

    logger.info(`Fetching order ${order_id}...`);
    const order = await getAllOrderWithItemsByOrderIdService(order_id);
    if (!order) {
      logger.warn(`Order ${order_id} not found`);
      return responseError(res, 404, "Order not found");
    }

    const restaurantResponse = await getRestaurantInformation(
      GLOBAL_SERVICE_URL,
      order.restaurant_id,
      token,
      `Restaurant with ID ${order.restaurant_id} not found`
    );

    if (!restaurantResponse?.restaurant) {
      logger.warn(`Restaurant with ID ${order.restaurant_id} not found`);
      return responseError(res, 404, "Restaurant not found");
    }
    const restaurant = restaurantResponse.restaurant;

    if (restaurant.owner_id !== userId) {
      logger.warn(
        `Unauthorized access attempt by user ${userId} on order ${order_id}`
      );
      return responseError(
        res,
        403,
        "You are not authorized to deliver this order"
      );
    }

    if (order.status === "Delivering") {
      logger.warn(`Order ${order_id} is already being delivered`);
      return responseError(res, 400, "Order is already being delivered");
    }

    if (order.status !== "Preparing") {
      logger.warn(
        `Order ${order_id} cannot be delivered (Current status: ${order.status})`
      );
      return responseError(
        res,
        400,
        "Order cannot be delivered from current status"
      );
    }

    const deliveringJob = await createOrderDeliveringJobService(
      pool,
      Number(order.order_id),
      { order_id: order.order_id, requested_by: userId }
    );

    if (!deliveringJob) {
      logger.error(`Failed to queue delivering job for order ${order_id}`);
      return responseError(res, 500, "Failed to set order to delivering");
    }

    logger.info(
      `Order ${order_id} delivering transition queued (job ${deliveringJob.id})`
    );

    return responseSuccess(
      res,
      202,
      "Order delivering accepted",
      "order_id",
      order.order_id
    );
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const completeOrderController = async (req, res) => {
  logger.info("COMPLETE ORDER CONTROLLER");
  try {
    const { userId } = req.user;
    const order_id = req.params.order_id;

    if (!order_id || isNaN(order_id)) {
      logger.error("Invalid order_id provided");
      return responseError(res, 400, "Invalid order ID");
    }

    logger.info(`Fetching order ${order_id}...`);
    const order = await getAllOrderWithItemsByOrderIdService(order_id);
    if (!order) {
      logger.warn(`Order ${order_id} not found`);
      return responseError(res, 404, "Order not found");
    }

    if (order.user_id !== userId) {
      logger.warn(
        `Unauthorized access attempt by user ${userId} on order ${order_id}. Order belongs to user ${order.user_id}`
      );
      return responseError(
        res,
        403,
        "You are not authorized to complete this order"
      );
    }

    if (order.status === "Completed") {
      logger.warn(`Order ${order_id} is already completed`);
      return responseError(res, 400, "Order is already completed");
    }

    if (order.status !== "Delivering") {
      logger.warn(
        `Order ${order_id} cannot be completed (Current status: ${order.status})`
      );
      return responseError(
        res,
        400,
        "Order must be in 'Delivering' status to be completed"
      );
    }

    logger.info(`Queueing completion for order ${order_id}...`);
    const completedAt = new Date();

    const restaurantResponse = await getRestaurantInformation(
      GLOBAL_SERVICE_URL,
      order.restaurant_id,
      internalAPIKey,
      `Restaurant with ID ${order.restaurant_id} not found`
    );

    if (!restaurantResponse?.restaurant) {
      logger.warn(`Restaurant with ID ${order.restaurant_id} not found`);
      return responseError(res, 500, "Restaurant information not available");
    }
    const restaurant = restaurantResponse.restaurant;

    const [ownerResult, customerResult] = await Promise.all([
      getUserInformation(
        GLOBAL_SERVICE_URL,
        restaurant.owner_id,
        internalAPIKey,
        `Owner with ID ${restaurant.owner_id} not found`
      ),
      getUserInformation(
        GLOBAL_SERVICE_URL,
        order.user_id,
        internalAPIKey,
        `Customer with ID ${order.user_id} not found`
      ),
    ]);

    if (!ownerResult?.user) {
      logger.warn(`Owner not found for user ${restaurant.owner_id}`);
      return responseError(res, 500, "Owner information not available");
    }

    if (!customerResult?.user) {
      logger.warn(`Customer not found for user ${order.user_id}`);
      return responseError(res, 500, "Customer information not available");
    }

    const itemsWithMenuDetails = await Promise.all(
      order.items.map(async (item) => {
        try {
          const menuResponse = await getMenuInformation(
            GLOBAL_SERVICE_URL,
            item.menu_id,
            internalAPIKey,
            `Menu with ID ${item.menu_id} not found`
          );

          const menu = menuResponse.menu;
          return {
            ...item,
            menu_name: menu?.name || menu?.menu_name || `Menu #${item.menu_id}`,
            menu_description: menu?.menu_description || "",
            menu_price: menu?.menu_price || 0,
            menu_image: menu?.image || menu?.menu_image || "",
            menu_category: menu?.category || "",
          };
        } catch (error) {
          logger.error(
            `Failed to fetch menu details for menu_id ${item.menu_id}:`,
            error.message
          );
          return {
            ...item,
            menu_name: `Menu #${item.menu_id}`,
            menu_description: "Menu details unavailable",
            menu_price: 0,
            menu_image: "",
            menu_category: "Unknown",
          };
        }
      })
    );

    const orderDetails = {
      order_id: order.order_id,
      restaurant_name: restaurant.restaurant_name,
      customer_name: customerResult.user.name,
      owner_name: ownerResult.user.name,
      owner_email: ownerResult.user.email,
      customer_email: customerResult.user.email,
      total_price: order.total_price,
      completed_at: completedAt,
      order: { ...order, status: "Completed", items: itemsWithMenuDetails },
    };

    const completedJob = await createOrderCompletedJobService(
      pool,
      Number(order.order_id),
      { completed_at: completedAt, order_details: orderDetails }
    );

    if (!completedJob) {
      logger.error(`Failed to queue completion for order ${order_id}`);
      return responseError(res, 500, "Failed to complete order");
    }

    logger.info(
      `Order ${order_id} completion queued (job ${completedJob.id})`
    );

    return responseSuccess(
      res,
      202,
      "Order completion accepted",
      "order_id",
      order.order_id
    );
  } catch (error) {
    logger.error("Internal server error", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const getOrderByIdController = async (req, res) => {
  logger.info("GET ORDER BY ID CONTROLLER");
  const { userId, role } = req.user;
  const { order_id } = req.params;

  try {
    const result = await getOrderByIdService(order_id);
    if (!result) {
      logger.warn(`Order ${order_id} not found`);
      return responseError(res, 404, "Order Not Found");
    }

    if (role !== "internal_service") {
      const isBuyerOwner = role === "user" && result.user_id === userId;
      const isSellerOwner = role === "seller" && result.seller_id === userId;
      if (!isBuyerOwner && !isSellerOwner) {
        logger.warn(
          `Unauthorized access attempt by ${role} ${userId} on order ${order_id}`
        );
        return responseError(res, 403, "You are not authorized to view this order");
      }
    }

    if (result.order_type === "CHECKOUT") {
      const orderItems = await getOrderItemsByOrderIdService(result.order_id);
      if (!orderItems || orderItems.length === 0) {
        logger.warn(`No items found for order ${order_id}`);
        return responseError(res, 404, "No items found for this order");
      }

      let addsOn = [];

      const orderItemAddsOnCategory = await getOrderAddsOnCategoryService(
        orderItems[0].order_item_id
      );
      if (
        orderItemAddsOnCategory !== null &&
        orderItemAddsOnCategory.length !== 0
      ) {
        const itemAddsOn = await Promise.all(
          orderItemAddsOnCategory.map(async (category) => {
            const addOnItems = await getOrderAddsOnItemService(
              category.category_id
            );
            return {
              ...category,
              items: addOnItems,
            };
          })
        );
        addsOn.push({
          order_item_id: orderItems[0].order_item_id,
          addsOn: itemAddsOn,
        });
      }

      const order = {
        ...result,
        ...orderItems[0],
        addsOn: addsOn,
      };
      logger.info(`Order ${order_id} fetched successfully`);
      return responseSuccess(
        res,
        200,
        "Order fetched successfully",
        "order",
        order
      );
    } else if (result.order_type === "CART") {
      const orderItems = await getOrderItemsByOrderIdService(result.order_id);
      let addsOn = [];
      if (orderItems.length > 0) {
        for (const item of orderItems) {
          const orderItemAddsOnCategory = await getOrderAddsOnCategoryService(
            item.order_item_id
          );
          if (
            orderItemAddsOnCategory !== null &&
            orderItemAddsOnCategory.length !== 0
          ) {
            const itemAddsOn = await Promise.all(
              orderItemAddsOnCategory.map(async (category) => {
                const addOnItems = await getOrderAddsOnItemService(
                  category.category_id
                );
                return {
                  ...category,
                  items: addOnItems,
                };
              })
            );
            addsOn.push({
              order_item_id: item.order_item_id,
              addsOn: itemAddsOn,
            });
          }
        }
      }

      const order = {
        ...result,
        items: orderItems,
        addsOn: addsOn,
      };

      logger.info(`Cart order ${order_id} fetched successfully`);
      return responseSuccess(
        res,
        200,
        "Order fetched successfully",
        "order",
        order
      );
    } else {
      logger.warn(`Invalid order type: ${result.order_type}`);
      return responseError(res, 400, "Invalid order type");
    }
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, error.message);
  }
};

export const payOrderController = async (req, res) => {
  logger.info("PAY ORDER CONTROLLER");
  try {
    const MIDTRANS_SERVER_KEY = process.env.MIDTRANS_SERVER_KEY;
    if (!MIDTRANS_SERVER_KEY) {
      logger.error("Server configuration error");
      return responseError(res, 500, "Server configuration error");
    }
    const {
      order_id,
      transaction_status,
      status_code,
      gross_amount,
      signature_key,
      transaction_time,
      transaction_id,
      payment_type,
      currency,
      expiry_time,
      custom_field1,
      custom_field2,
    } = req.body;

    if (!order_id || !status_code || !gross_amount || !signature_key) {
      logger.warn("Missing required payment information");
      return responseError(res, 400, "Missing required payment information");
    }

    const expectedSignature = crypto
      .createHash("sha512")
      .update(`${order_id}${status_code}${gross_amount}${MIDTRANS_SERVER_KEY}`)
      .digest("hex");

    const signatureBuffer = Buffer.from(signature_key);
    const expectedBuffer = Buffer.from(expectedSignature);

    const isSignatureValid =
      signatureBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(signatureBuffer, expectedBuffer);

    if (!isSignatureValid) {
      logger.warn("Invalid signature key");
      return responseError(res, 403, "Invalid signature key");
    }

    const shippingFields = parseJsonArrayField(custom_field1);
    const shippingProvince = shippingFields[0] ?? "unknown";
    const shippingCity = shippingFields[1] ?? "unknown";
    const shippingDistrict = shippingFields[2] ?? "unknown";
    const shippingVillage = shippingFields[3] ?? "unknown";
    const shippingAddress = shippingFields[4] ?? "unknown";
    const shippingPhone = shippingFields[5] ?? "unknown";
    const shippingName = shippingFields[6] ?? "unknown";

    const pricingFields = parseJsonArrayField(custom_field2);
    const tax = pricingFields[0] ?? 0;
    const transactionNet = pricingFields[1] ?? 0;

    if (transaction_status === "pending") {
      let newTransaction;
      if (payment_type === "bank_transfer") {
        const { va_number = null, bank = null } = req.body.va_numbers?.[0] || {};
        newTransaction = {
          order_id: order_id,
          currency: currency,
          transaction_time: transaction_time,
          expiry_time: expiry_time,
          gross_amount: gross_amount,
          bank: bank,
          shipping_province: shippingProvince,
          shipping_city: shippingCity,
          shipping_district: shippingDistrict,
          shipping_village: shippingVillage,
          shipping_address: shippingAddress,
          shipping_phone: shippingPhone,
          shipping_name: shippingName,
          va_number: va_number,
          payment_type: payment_type,
          transaction_status: transaction_status,
          transaction_net: transactionNet,
          tax: tax,
        };
      } else if (payment_type === "qris") {
        newTransaction = {
          order_id: order_id,
          currency: currency,
          transaction_time: transaction_time,
          expiry_time: expiry_time,
          gross_amount: gross_amount,
          payment_type: payment_type,
          shipping_province: shippingProvince,
          shipping_city: shippingCity,
          shipping_district: shippingDistrict,
          shipping_village: shippingVillage,
          shipping_address: shippingAddress,
          shipping_phone: shippingPhone,
          shipping_name: shippingName,
          transaction_status: transaction_status,
          transaction_net: transactionNet,
          tax: tax,
        };
      }

      const existingTransaction = await getTransactionByOrderIdService(
        order_id
      );
      if (existingTransaction) {
        await createTransactionService({
          ...newTransaction,
          id: existingTransaction.transaction_id,
        });
      } else {
        await createTransactionService(newTransaction);
      }

      const pendingOrder = await pendingOrderService(order_id);
      if (pendingOrder) {
        await armOrderExpiry(order_id);
        // Order will be automatically cancelled by Redis TTL / cron job if not paid within 30 minutes
        logger.info(
          `Transaction ${order_id} set to pending - will auto-cancel in 30 minutes if unpaid`
        );
      } else {
        logger.info(
          `Skipped setting order ${order_id} to pending (not in Waiting state)`
        );
      }

      logger.info(`Transaction ${order_id} set to pending`);
      return responseSuccess(
        res,
        200,
        "Transaction pending processed successfully",
        "order_id",
        order_id
      );
    }

    const isAcceptedCapture =
      transaction_status === "capture" &&
      (!req.body.fraud_status || req.body.fraud_status === "accept");

    if (transaction_status === "settlement" || isAcceptedCapture) {
      const resolvedOrderId = Number.parseInt(order_id, 10);

      if (!Number.isInteger(resolvedOrderId)) {
        logger.error(`Invalid order_id in settlement webhook: ${order_id}`);
        return responseError(res, 400, "Invalid order id");
      }

      try {
        const orderDetailData = await getOrderDetailsInformation(
          resolvedOrderId,
          internalAPIKey
        );

        const vaNumber = req.body.va_numbers?.[0]?.va_number ?? null;
        const bank = req.body.va_numbers?.[0]?.bank ?? req.body.bank ?? null;

        const settlementJob = await createPaymentSettledOrderJobService(
          pool,
          resolvedOrderId,
          {
            transaction_status,
            transaction: {
              order_id: resolvedOrderId,
              currency,
              transaction_time,
              expiry_time,
              gross_amount,
              bank,
              va_number: vaNumber,
              payment_type,
              shipping_province: shippingProvince,
              shipping_city: shippingCity,
              shipping_district: shippingDistrict,
              shipping_village: shippingVillage,
              shipping_address: shippingAddress,
              shipping_phone: shippingPhone,
              shipping_name: shippingName,
              transaction_net: transactionNet,
              tax,
            },
            order_details: orderDetailData,
          }
        );

        if (!settlementJob) {
          logger.error(
            `Failed to queue settlement job for order ${resolvedOrderId}`
          );
          return responseError(res, 500, "Failed to queue settlement job");
        }

        logger.info(
          `Transaction ${resolvedOrderId} queued for settlement processing (job ${settlementJob.id})`
        );
        return responseSuccess(
          res,
          200,
          "Order payment accepted",
          "order_id",
          resolvedOrderId
        );
      } catch (error) {
        logger.error("Error queueing payment settlement:", error);
        return responseError(res, 500, "Error processing payment");
      }
    } else if (
      transaction_status === "cancel" ||
      transaction_status === "expire"
    ) {
      const resolvedOrderId = Number.parseInt(order_id, 10);

      if (!Number.isInteger(resolvedOrderId)) {
        logger.error(
          `Invalid order_id in ${transaction_status} webhook: ${order_id}`
        );
        return responseError(res, 400, "Invalid order id");
      }

      const cancelledOrder = await cancelOrderFromWebhookService(resolvedOrderId);
      if (cancelledOrder) {
        await disarmOrderExpiry(resolvedOrderId);
        await publishOrderStatusChanged(cancelledOrder);
        logger.info(
          `Order ${resolvedOrderId} cancelled from Midtrans ${transaction_status} webhook`
        );
      } else {
        logger.info(
          `Midtrans ${transaction_status} webhook for order ${resolvedOrderId} skipped (not in Waiting/Pending state)`
        );
      }

      return responseSuccess(
        res,
        200,
        `Transaction ${transaction_status} processed`,
        "order_id",
        resolvedOrderId
      );
    } else if (transaction_status === "deny") {
      // Keep order in Waiting/Pending so the customer can retry with another payment method before expiry
      logger.info(
        `Transaction ${order_id} status: deny (order kept open for payment retry)`
      );
      return responseSuccess(
        res,
        200,
        "Transaction deny processed",
        "order_id",
        order_id
      );
    } else {
      logger.info(
        `Unknown transaction status: ${transaction_status} for order: ${order_id}`
      );
      return responseSuccess(
        res,
        200,
        `Transaction status ${transaction_status} acknowledged`,
        "order_id",
        order_id
      );
    }
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const updateOrder = async (req, res) => {
  logger.info("UPDATE ORDER CONTROLLER");
  if (req.user?.role !== "internal_service") {
    return responseError(res, 403, "You are not authorized to update this order");
  }
  try {
    const { order_id } = req.params;
    const { status } = req.body;
    const validStatuses = [
      "pending",
      "preparing",
      "delivered,",
      "Completed",
      "Cancelled",
    ];

    if (!validStatuses.includes(status)) {
      logger.warn("Invalid status value");
      return responseError(res, 400, "Invalid status value");
    }

    const result = await updateOrderStatusService(order_id, status);
    if (!result) {
      logger.warn(`Order ${order_id} not found`);
      return responseError(res, 404, "Order Not Found");
    }

    const io = req.app.get("io");

    io.emit("orderUpdated", result);
    logger.info(`Order ${order_id} updated successfully`);
    return responseSuccess(
      res,
      200,
      "Order updated successfully",
      "order",
      result
    );
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const deleteOrder = async (req, res) => {
  logger.info("DELETE ORDER CONTROLLER");
  if (req.user?.role !== "internal_service") {
    return responseError(res, 403, "You are not authorized to delete this order");
  }
  try {
    const { order_id } = req.params;
    const result = await deleteOrderService(order_id);

    if (result.rows.length === 0) {
      logger.warn(`Order ${order_id} not found`);
      return responseError(res, 404, "Order Not Found");
    }
    logger.info(`Order ${order_id} deleted successfully`);
    return responseSuccess(res, 200, "Order deleted successfully");
  } catch (error) {
    logger.error("Internal server error:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const thanksController = async (req, res) => {
  logger.info("THANKS CONTROLLER");
  const { order_id, status_code, transaction_status } = req.query;

  if (!order_id || !status_code || !transaction_status) {
    logger.warn("Missing required parameters");
    return responseError(res, 400, "Missing required parameters");
  }
  logger.info("Redirecting to thanks page");
  return res.redirect(
    `${CLIENT_URL}/thanks?order_id=${order_id}&status_code=${status_code}&transaction_status=${transaction_status}`
  );
};

export const checkMidtransStatusController = async (req, res) => {
  logger.info("CHECK MIDTRANS STATUS CONTROLLER");
  try {
    const { order_id } = req.query;
    const MIDTRANS_SERVER_KEY = process.env.MIDTRANS_SERVER_KEY;
    const base64Auth = `Basic ${Buffer.from(`${MIDTRANS_SERVER_KEY}:`).toString(
      "base64"
    )}`;

    const response = await axios.get(
      `${process.env.MIDTRANS_CHECK_TRANSACTION_URL}/${order_id}/status`,
      {
        headers: { Authorization: base64Auth },
      }
    );
    logger.info("Midtrans status check successful");
    return responseSuccess(
      res,
      200,
      "Midtrans status check successful",
      "data",
      response.data
    );
  } catch (err) {
    logger.error("Error checking Midtrans status:", err);
    return responseError(res, 500, err.message);
  }
};

export const saveSnapTokenController = async (req, res) => {
  logger.info("SAVE SNAP TOKEN CONTROLLER");
  const { order_id, snap_token } = req.body;
  const { userId, role } = req.user;
  const order = await getOrderByIdService(order_id);
  if (!order) {
    return responseError(res, 404, "Order not found");
  }
  if (role !== "internal_service" && order.user_id !== userId) {
    return responseError(res, 403, "You are not authorized to update this order");
  }
  const response = await saveSnapTokenService(order_id, snap_token);
  if (!response) {
    logger.error("Failed to save snap token");
    return responseError(res, 500, "Failed to save snap token");
  }
  logger.info("Snap token saved successfully");
  return responseSuccess(
    res,
    201,
    "Snap token saved successfully",
    "snap_token",
    response.snap_token
  );
};

export const getSnapTokenController = async (req, res) => {
  logger.info("GET SNAP TOKEN CONTROLLER");
  const { order_id } = req.params;
  const { userId, role } = req.user;
  try {
    const order = await getOrderByIdService(order_id);
    if (!order) {
      return responseError(res, 404, "Order not found");
    }
    if (role !== "internal_service" && order.user_id !== userId) {
      return responseError(res, 403, "You are not authorized to view this snap token");
    }
    const response = await getSnapTokenService(order_id);
    if (!response) {
      logger.warn(`Snap token not found for order ${order_id}`);
      return responseError(res, 404, "Snap token not found");
    }
    logger.info("Snap token fetched successfully");
    return responseSuccess(
      res,
      200,
      "Snap token fetched successfully",
      "snap_token",
      response.snap_token
    );
  } catch (err) {
    logger.error("Error fetching snap token:", err);
    return responseError(res, 500, "Internal server error");
  }
};

export const getOrdersByRestaurantIdController = async (req, res) => {
  logger.info("GET ORDERS BY RESTAURANT ID CONTROLLER");
  const { userId, role } = req.user;
  const token = req.headers.authorization;

  try {
    if (role !== "seller") {
      logger.warn("Unauthorized access attempt by user", { userId });
      return responseError(
        res,
        403,
        "You are not authorized to view these orders"
      );
    }

    const sellerOrders = await getOrdersBySellerIdService(userId, "");
    if (sellerOrders.length === 0) {
      logger.warn("No orders found for seller", { userId });
      return responseError(res, 404, "No orders found for this seller");
    }

    const ordersWithDetails = await Promise.all(
      sellerOrders.map(async (order) => {
        try {
          // Get order items
          let items = await getOrderItemsByOrderIdService(order.order_id);
          if (!items || items.length === 0) {
            logger.warn(`No items found for order ${order.order_id}`);
            return {
              ...order,
              error: "No items found for this order",
            };
          }

          // Process addons for each order item
          let totalAddonPrice = 0;
          let allAddons = []; // Array to store all addon details

          if (items && items.length > 0) {
            for (const item of items) {
              logger.info(`Processing addons for item: ${item.order_item_id}`);

              const orderItemAddsOnCategory =
                await getOrderAddsOnCategoryService(item.order_item_id);
              logger.info(
                `Addon categories found: ${
                  orderItemAddsOnCategory?.length || 0
                }`
              );

              // Initialize addons array for this item
              item.addons = [];

              if (
                orderItemAddsOnCategory &&
                orderItemAddsOnCategory.length > 0
              ) {
                for (const category of orderItemAddsOnCategory) {
                  const addOnItems = await getOrderAddsOnItemService(
                    category.category_id
                  );
                  logger.info(
                    `Addon items in category ${category.category_id}: ${
                      addOnItems?.length || 0
                    }`
                  );

                  if (addOnItems && addOnItems.length > 0) {
                    const categoryAddons = addOnItems.map((addon) => {
                      const price = parseFloat(addon.adds_on_price) || 0;
                      const quantity = addon.quantity || 1;
                      const itemTotal = price * quantity;

                      logger.info(
                        `Addon item: ${addon.adds_on_name}, Price: ${price}, Qty: ${quantity}, Total: ${itemTotal}`
                      );

                      const addonDetail = {
                        addon_id: addon.adds_on_id,
                        addon_name: addon.adds_on_name,
                        addon_price: price,
                        quantity: quantity,
                        total_price: itemTotal,
                        category_id: category.category_id,
                        category_name: category.category_name,
                        order_item_id: item.order_item_id,
                      };

                      totalAddonPrice += itemTotal;
                      return addonDetail;
                    });

                    // Add category addons to item
                    item.addons.push({
                      category_id: category.category_id,
                      category_name: category.category_name,
                      addons: categoryAddons,
                    });

                    // Add to global addons array
                    allAddons.push(...categoryAddons);

                    const categoryAddonPrice = categoryAddons.reduce(
                      (sum, addon) => sum + addon.total_price,
                      0
                    );
                    logger.info(
                      `Category ${category.category_name} addon total: ${categoryAddonPrice}`
                    );
                  }
                }
              }
            }
          }

          logger.info(
            `Final total addon price for order ${order.order_id}: ${totalAddonPrice}`
          );

          const user = await axios.get(
            `${GLOBAL_SERVICE_URL}/user/user/${order.user_id}`,
            {
              headers: {
                Authorization: token,
                "Content-Type": "application/json",
              },
            }
          );

          return {
            ...order,
            user: user.data.user,
            items: items,
            addon_price: totalAddonPrice,
            total_addons: allAddons.length,
            addon_summary: allAddons,
          };
        } catch (err) {
          logger.error(
            `Error processing order ${order.order_id}:`,
            err.message
          );
          return {
            ...order,
            error: "Failed to fetch complete order details",
          };
        }
      })
    );

    logger.info("Orders with addons fetched successfully");
    return responseSuccess(
      res,
      200,
      "Orders fetched successfully",
      "orders",
      ordersWithDetails
    );
  } catch (error) {
    logger.error("Error fetching restaurant orders:", error.message);
    return responseError(res, 500, "Failed to retrieve orders", error.message);
  }
};

export const getRestaurantDashboardByRestaurantIdController = async (
  req,
  res
) => {
  logger.info("GET RESTAURANT DASHBOARD BY RESTAURANT ID CONTROLLER");
  const { userId, role } = req.user;
  const token = req.headers.authorization;

  try {
    if (role !== "seller") {
      logger.warn("Unauthorized access attempt by user", { userId });
      return responseError(
        res,
        403,
        "You are not authorized to view these orders"
      );
    }

    const restaurantResponse = await axios.get(
      `${GLOBAL_SERVICE_URL}/restaurant/restaurant`,
      {
        headers: {
          Authorization: token,
          "Content-Type": "application/json",
        },
      }
    );

    const restaurant = restaurantResponse.data.restaurant;
    const restaurant_id = restaurant.restaurant_id;

    if (restaurant.owner_id !== userId) {
      logger.warn("Unauthorized access attempt by user", { userId });
      return responseError(
        res,
        403,
        "You are not authorized to view these orders"
      );
    }

    const orders = await getOrdersByRestaurantIdService(restaurant_id);
    if (orders.length === 0) {
      logger.warn("No orders found");
      return responseError(res, 404, "No orders found");
    }

    const ordersWithDetails = await Promise.all(
      orders.map(async (order) => {
        try {
          let orderItems = [];
          let menuItems = [];
          let userInfo = null;

          if (order.order_type === "CART") {
            orderItems = await getOrderItemsByOrderIdService(order.order_id);

            const menuPromises = orderItems.map((item) =>
              axios.get(
                `${GLOBAL_SERVICE_URL}/restaurant/menu-by-id/${item.menu_id}`,
                {
                  headers: {
                    Authorization: token,
                    "Content-Type": "application/json",
                  },
                }
              )
            );

            const menuResponses = await Promise.all(menuPromises);
            menuItems = menuResponses.map((response) => response.data.menu);
          } else {
            orderItems = [order];

            const menuResponse = await axios.get(
              `${GLOBAL_SERVICE_URL}/restaurant/menu-by-id/${order.menu_id}`,
              {
                headers: {
                  Authorization: token,
                  "Content-Type": "application/json",
                },
              }
            );

            menuItems = [menuResponse.data.menu];
          }

          const userResponse = await axios.get(
            `${GLOBAL_SERVICE_URL}/user/user/${order.user_id}`,
            {
              headers: {
                Authorization: token,
                "Content-Type": "application/json",
              },
            }
          );

          userInfo = userResponse.data.user;

          return {
            ...order,
            items: order.order_type === "CART" ? orderItems : null,
            menu: menuItems,
            user: userInfo,
          };
        } catch (err) {
          logger.error(
            `Error processing order ${order.order_id}:`,
            err.message
          );
          return {
            ...order,
            error: "Failed to fetch complete details for this order",
          };
        }
      })
    );

    logger.info("Orders fetched successfully");
    return responseSuccess(
      res,
      200,
      "Orders fetched successfully",
      "orders",
      ordersWithDetails
    );
  } catch (error) {
    logger.error("Error fetching restaurant orders:", error.message);
    return responseError(res, 500, "Failed to retrieve orders", error.message);
  }
};

export const getRestaurantOrderController = async (req, res) => {
  logger.info("GET RESTAURANT ORDER CONTROLLER");
  const { role, userId } = req.user;
  const { order_id } = req.params;
  const token = req.headers.authorization;

  if (role !== "seller") {
    logger.warn("Unauthorized access attempt by user");
    return responseError(res, 403, "You are not authorized to view this order");
  }

  if (!order_id) {
    logger.warn("Missing order_id");
    return responseError(res, 400, "Missing order_id");
  }

  try {
    const order = await getOrderByIdService(order_id);
    if (!order) {
      logger.warn("Order not found");
      return responseError(res, 404, "Order not found");
    }

    if (order.seller_id !== userId) {
      logger.warn(
        `Unauthorized access attempt by user ${userId} on order ${order_id}`
      );
      return responseError(
        res,
        403,
        "You are not authorized to view this order"
      );
    }

    const orderItems = await getOrderItemsByOrderIdService(order.order_id);
    if (!orderItems || orderItems.length === 0) {
      logger.warn("No items found for this order");
      return responseError(res, 404, "No items found for this order");
    }

    let totalAddonPrice = 0;
    let allAddons = [];

    if (orderItems && orderItems.length > 0) {
      for (const item of orderItems) {
        logger.info(`Processing addons for item: ${item.order_item_id}`);

        const orderItemAddsOnCategory = await getOrderAddsOnCategoryService(
          item.order_item_id
        );
        logger.info(
          `Addon categories found: ${orderItemAddsOnCategory?.length || 0}`
        );

        item.addons = [];

        if (orderItemAddsOnCategory && orderItemAddsOnCategory.length > 0) {
          for (const category of orderItemAddsOnCategory) {
            const addOnItems = await getOrderAddsOnItemService(
              category.category_id
            );
            logger.info(
              `Addon items in category ${category.category_id}: ${
                addOnItems?.length || 0
              }`
            );

            if (addOnItems && addOnItems.length > 0) {
              const categoryAddons = addOnItems.map((addon) => {
                const price = parseFloat(addon.adds_on_price) || 0;
                const quantity = addon.quantity || 1;
                const itemTotal = price * quantity;

                logger.info(
                  `Addon item: ${addon.adds_on_name}, Price: ${price}, Qty: ${quantity}, Total: ${itemTotal}`
                );

                const addonDetail = {
                  addon_id: addon.adds_on_id,
                  addon_name: addon.adds_on_name,
                  addon_price: price,
                  quantity: quantity,
                  total_price: itemTotal,
                  category_id: category.category_id,
                  category_name: category.category_name,
                  order_item_id: item.order_item_id,
                };

                totalAddonPrice += itemTotal;
                return addonDetail;
              });

              item.addons.push({
                category_id: category.category_id,
                category_name: category.category_name,
                addons: categoryAddons,
              });

              allAddons.push(...categoryAddons);

              const categoryAddonPrice = categoryAddons.reduce(
                (sum, addon) => sum + addon.total_price,
                0
              );
              logger.info(
                `Category ${category.category_name} addon total: ${categoryAddonPrice}`
              );
            }
          }
        }
      }
    }

    logger.info(`Final total addon price: ${totalAddonPrice}`);

    const userResponse = await axios.get(
      `${GLOBAL_SERVICE_URL}/user/user/${order.user_id}`,
      {
        headers: {
          Authorization: token,
          "Content-Type": "application/json",
        },
      }
    );

    if (!userResponse || !userResponse.data || !userResponse.data.user) {
      logger.warn("User not found");
      return responseError(res, 404, "User not found");
    }

    const transaction = await getTransactionByOrderIdService(order_id);
    if (!transaction) {
      logger.warn("Transaction not found");
      return responseError(res, 404, "Transaction not found");
    }

    const finalOrder = {
      ...order,
      items: orderItems,
      user: userResponse.data.user,
      transaction,
      addon_price: totalAddonPrice,
      total_addons: allAddons.length,
      addon_summary: allAddons,
    };

    logger.info("Order fetched successfully");
    return responseSuccess(
      res,
      200,
      "Order fetched successfully",
      "order",
      finalOrder
    );
  } catch (err) {
    logger.error("Error fetching order:", err.message);
    return responseError(res, 500, "Internal server error");
  }
};

export const getCartItemsController = async (req, res) => {
  logger.info("GET CART ITEMS CONTROLLER");
  const { userId, role } = req.user;

  if (role !== "user") {
    logger.warn("Unauthorized access attempt by user");
    return responseError(res, 403, "You are not authorized to view this order");
  }

  try {
    const carts = await getCartsService(userId);
    if (!carts || carts.length === 0) {
      logger.warn("Carts not found");
      return responseSuccess(res, 200, "Carts is Empty", "cart", []);
    }

    const cartItems = await getCartItemsService(carts[0].cart_id);
    if (!cartItems || cartItems.length === 0) {
      logger.warn("Cart items not found");
      return responseSuccess(res, 200, "Cart is Empty", "cart", []);
    }
    const groupedCartItems = cartItems.reduce((acc, item) => {
      const { cart_id, menu_id, quantity } = item;
      const key = `${cart_id}-${menu_id}-${item.cart_item_id}`;
      if (!acc[key]) {
        acc[key] = {
          cart_id,
          cart_item_id: item.cart_item_id,
          menu_id,
          total_quantity: 0,
          note: item.note || "",
          created_at: item.created_at,
          updated_at: item.updated_at,
          menu: item.menu || null,
        };
      }

      acc[key].total_quantity += quantity;
      return acc;
    }, {});

    const finalCartItems = Object.values(groupedCartItems);
    console.log("Final cart items after grouping:", finalCartItems);

    logger.info("Cart items fetched successfully");

    const cartItemsWithMenu = await Promise.all(
      finalCartItems.map(async (item) => {
        try {
          const response = await axios.get(
            `${GLOBAL_SERVICE_URL}/restaurant/menu-by-id/${item.menu_id}`,
            {
              headers: {
                Authorization: req.headers.authorization,
                "Content-Type": "application/json",
              },
            }
          );

          const addsOnCategory = await getCartAddsOnCategoryService(
            item.cart_item_id
          );
          let addsOnItems = [];
          if (addsOnCategory && addsOnCategory.length > 0) {
            addsOnItems = await Promise.all(
              addsOnCategory.map(async (category) => {
                const addOnItems = await getCartAddsOnItemService(
                  category.category_id
                );
                return {
                  ...category,
                  items: addOnItems,
                };
              })
            );
          }

          return {
            ...item,
            menu: response.data.menu,
            addsOn: addsOnItems,
          };
        } catch (err) {
          logger.error(
            `Failed to fetch menu for menu_id ${item.menu_id}:`,
            err.message
          );
          return {
            ...item,
            menu: null,
          };
        }
      })
    );

    return responseSuccess(
      res,
      200,
      "Cart items fetched successfully",
      "cartItems",
      cartItemsWithMenu
    );
  } catch (err) {
    logger.error("Error fetching cart items:", err);
    return responseError(res, 500, "Internal server error");
  }
};

export const checkoutCartController = async (req, res) => {
  logger.info("CHECKOUT CART CONTROLLER");
  const { userId, role } = req.user;
  const { cart_id } = req.params;
  const authHeader = req.headers.authorization;
  const token = authHeader.split(" ")[1];
  const idempotencyKey = getIdempotencyKey(req);

  if (role !== "user") {
    logger.warn("Unauthorized access attempt by user");
    return responseError(res, 403, "You are not authorized to view this order");
  }

  if (!cart_id) {
    logger.warn("Missing cart_id");
    return responseError(res, 400, "Missing cart_id");
  }

  try {
    if (idempotencyKey) {
      const existingOrder = await getOrderByIdempotencyKeyService(
        idempotencyKey,
        userId
      );
      if (existingOrder) {
        logger.info(
          `♻️ Returning existing order ${existingOrder.order_id} for Idempotency-Key`
        );
        return respondWithExistingOrder(res, existingOrder);
      }
    }

    const { shipping, isComplete: hasShipping } = getShippingFromBody(req.body);
    const cart = await getCartService(cart_id, userId);
    if (!cart) {
      logger.warn("Cart not found");
      return responseError(res, 404, "Cart not found");
    }

    const cartItems = await getCartItemsService(cart_id);

    const groupedCartItems = cartItems.reduce((acc, item) => {
      const { cart_id, quantity, menu_id, cart_item_id } = item;
      const key = `${cart_id}-${menu_id}-${cart_item_id}`;

      if (!acc[key]) {
        acc[key] = {
          cart_id,
          cart_item_id,
          menu_id,
          total_quantity: 0,
        };
      }

      acc[key].total_quantity += quantity;
      return acc;
    }, {});

    const finalCartItems = Object.values(groupedCartItems);

    for (const item of finalCartItems) {
      try {
        const addsOnCategory = await getCartAddsOnCategoryService(
          item.cart_item_id
        );
        if (addsOnCategory && addsOnCategory.length > 0) {
          item.addsOn = await Promise.all(
            addsOnCategory.map(async (category) => ({
              category_id: category.category_id,
              category_name: category.category_name,
              max_selectable: category.max_selectable,
              is_required: category.is_required || false,
              items: await getCartAddsOnItemService(category.category_id),
            }))
          );
        } else {
          item.addsOn = [];
        }
      } catch (error) {
        logger.error(
          `Error fetching add-ons for cart item ${item.cart_item_id}:`,
          error
        );
        item.addsOn = [];
      }
    }

    const menuData = new Map();
    let restaurantResponse;

    if (finalCartItems.length > 0) {
      try {
        for (const item of finalCartItems) {
          const menuId = item.menu_id;

          logger.info("Fetching menu data", { menuId });
          const menuRes = await axios.get(
            `${GLOBAL_SERVICE_URL}/restaurant/menu-by-Id/${menuId}`,
            {
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
            }
          );

          if (!menuRes.data?.menu) {
            logger.error("Menu not found", { menuId });
            return responseError(res, 404, `Menu with ID ${menuId} not found`);
          }

          menuData.set(menuId, menuRes.data.menu);

          if (!restaurantResponse) {
            const restaurantId = menuRes.data.menu.restaurant_id;
            logger.info("Fetching restaurant data", { restaurantId });

            const restaurantRes = await axios.get(
              `${GLOBAL_SERVICE_URL}/restaurant/restaurant/${restaurantId}`,
              {
                headers: {
                  Authorization: `Bearer ${token}`,
                  "Content-Type": "application/json",
                },
              }
            );

            if (!restaurantRes.data?.restaurant) {
              logger.error("Restaurant not found", { restaurantId });
              return responseError(
                res,
                404,
                `Restaurant with ID ${restaurantId} not found`
              );
            }
            restaurantResponse = restaurantRes.data.restaurant;
          }
        }
      } catch (error) {
        logger.error("Failed to fetch menu or restaurant data", {
          error: error.message,
          stack: error.stack,
        });
        return responseError(res, 500, "Failed to validate cart items");
      }
    }

    logger.info("Creating order from cart id:", cart_id);
    let order;
    let paymentJob = null;

    const totalQuantity = finalCartItems.reduce(
      (acc, item) => acc + item.total_quantity,
      0
    );

    const tax = Number.isFinite(Number(req.body?.tax))
      ? Number(req.body.tax)
      : DEFAULT_TAX;
    const fallbackItemPrice = finalCartItems.reduce((acc, item) => {
      const menuInfo = menuData.get(item.menu_id);
      const menuPrice = Number(menuInfo?.menu_price || 0);
      const addOnsPrice = (item.addsOn || []).reduce(
        (categorySum, category) =>
          categorySum +
          (category.items || []).reduce(
            (addOnSum, addOn) => addOnSum + Number(addOn.adds_on_price || 0),
            0
          ),
        0
      );
      return (
        acc + menuPrice * Number(item.total_quantity || 0) + addOnsPrice
      );
    }, 0);
    const itemPrice = Number(
      req.body?.itemPrice ?? req.body?.item_price ?? fallbackItemPrice
    );

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      order = await createOrderService(client, {
        userId: userId,
        restaurantId: cart.restaurant_id,
        orderType: "CART",
        restaurantName: restaurantResponse.restaurant_name,
        restaurantCity: restaurantResponse.restaurant_city,
        restaurantProvince: restaurantResponse.restaurant_province,
        restaurantDistrict: restaurantResponse.restaurant_district,
        restaurantVillage: restaurantResponse.restaurant_village,
        restaurantAddress: restaurantResponse.restaurant_address,
        restaurantImage: restaurantResponse.restaurant_image,
        quantity: totalQuantity,
        sellerId: restaurantResponse.owner_id,
        idempotencyKey,
      });

      if (!order || !order.order_id) {
        throw new Error(
          "Failed to create order from cart - no order ID returned"
        );
      }
      logger.info("Order created successfully:", { orderId: order.order_id });
      for (const item of finalCartItems) {
        const menuInfo = menuData.get(item.menu_id);
        if (!menuInfo) {
          throw new Error(`Menu data not found for menu_id: ${item.menu_id}`);
        }
        const orderItem = await createOrderItemService(client, order.order_id, {
          menuId: item.menu_id,
          quantity: item.total_quantity,
          menuName: menuInfo.menu_name,
          menuDescription: menuInfo.menu_description,
          menuPrice: menuInfo.menu_price,
          menuImage: menuInfo.menu_image,
          menuCategory: menuInfo.menu_category,
        });
        if (!orderItem) {
          throw new Error(
            `Failed to create order item for menu_id: ${item.menu_id}`
          );
        }
        if (item.addsOn && item.addsOn.length > 0) {
          for (const addOnCategoryItem of item.addsOn) {
            logger.info(
              "Creating order add-on category:",
              addOnCategoryItem.category_name
            );
            const addOnCategory = await createOrderAddsOnCategoryService(
              client,
              {
                orderItemId: orderItem.order_item_id,
                categoryName: addOnCategoryItem.category_name,
                isRequired: addOnCategoryItem.is_required || false,
                maxSelectable: addOnCategoryItem.max_selectable || 0,
              }
            );

            if (!addOnCategory) {
              throw new Error(
                `Failed to create order add-on category: ${addOnCategoryItem.category_name}`
              );
            }

            for (const addOnItemItem of addOnCategoryItem.items) {
              logger.info(
                "Creating order add-on item:",
                addOnItemItem.adds_on_name
              );
              const addOnItem = await createOrderAddsOnItemService(client, {
                categoryId: addOnCategory.category_id,
                addsOnName: addOnItemItem.adds_on_name,
                addsOnPrice: addOnItemItem.adds_on_price,
              });

              if (!addOnItem) {
                throw new Error(
                  `Failed to create order add-on item: ${addOnItemItem.adds_on_name}`
                );
              }
            }
          }
        }
      }

      logger.info("Order items created successfully");

      if (hasShipping) {
        paymentJob = await createPaymentCreateOrderJobService(
          client,
          order.order_id,
          buildPaymentPayload({ userId, shipping, itemPrice, tax })
        );
      } else {
        logger.warn(
          `Order ${order.order_id} created without shipping data; payment.create job not queued`
        );
      }

      logger.info("Resetting cart");
      await deleteUserCartService(userId);
      await client.query("COMMIT");
      client.release();
    } catch (err) {
      await client.query("ROLLBACK");
      client.release();

      if (err.code === "23505" && idempotencyKey) {
        const existingOrder = await getOrderByIdempotencyKeyService(
          idempotencyKey,
          userId
        );
        if (existingOrder) {
          logger.info(
            `♻️ Idempotency conflict resolved to order ${existingOrder.order_id}`
          );
          return respondWithExistingOrder(res, existingOrder);
        }
      }

      logger.error("Transaction failed, rolled back:", {
        error: err.message,
        stack: err.stack,
        orderId: order?.order_id,
      });
      throw err;
    }

    await armOrderExpiry(order.order_id);

    logger.info("Order created successfully:", order);
    return responseSuccess(
      res,
      paymentJob ? 202 : 200,
      paymentJob
        ? "Order accepted for payment processing"
        : "Order created successfully",
      "order",
      order
    );
  } catch (err) {
    logger.error("Error in checkout cart controller:", {
      error: err.message,
      stack: err.stack,
    });
    return responseError(res, 500, err.message || "Internal server error");
  }
};

export const getTTLOrderController = async (req, res) => {
  logger.info("GET TTL ORDER CONTROLLER");
  const { order_id } = req.params;
  const key = `order:${order_id}`;
  try {
    const redisClient = getRedisClient();
    if (!redisClient) {
      logger.error("Redis client not initialized");
      return responseError(res, 500, "Redis client not initialized");
    }
    const ttl = await redisClient.ttl(key);
    if (ttl === -2) {
      logger.warn(`Order ${order_id} not found in Redis`);
      return responseError(res, 404, "Order not found");
    }

    logger.info(`Order ${order_id} TTL: ${ttl} seconds`);
    return responseSuccess(
      res,
      200,
      `Order ${order_id} TTL fetched successfully`,
      "ttl",
      ttl
    );
  } catch (err) {
    logger.error("Error fetching TTL for order:", err);
    return responseError(res, 500, "Internal server error");
  }
};

export const getSellerSummaryController = async (req, res) => {
  logger.info("GET SELLER SUMMARY CONTROLLER");
  const { userId, role } = req.user;
  if (role !== "seller") {
    logger.warn("Unauthorized access attempt by user", { userId });
    return responseError(
      res,
      403,
      "You are not authorized to view this summary"
    );
  }

  try {
    const ordersSummaryStats = camelize(await getSellerSummaryService(userId));
    if (!ordersSummaryStats || ordersSummaryStats.length === 0) {
      logger.warn("No orders found for seller", { userId });
      return responseError(res, 404, "No orders found for this seller");
    }
    const userData = await getUserInformation(
      GLOBAL_SERVICE_URL,
      parseInt(ordersSummaryStats.highestFrequentlyOrderUser),
      internalAPIKey,
      `Owner with ID ${ordersSummaryStats.highestFrequentlyOrderUser} not found`
    );
    const orders = camelize(await getSellerOrderSummaryService(userId));
    if (!orders || orders.length === 0) {
      logger.warn("No order summary found for seller", { userId });
      return responseError(res, 404, "No order summary found for this seller");
    }
    ordersSummaryStats.highestFrequentlyOrderUser = userData.user;
    const ordersSummary = {
      ...ordersSummaryStats,
      orders: orders,
    };
    return responseSuccess(
      res,
      200,
      "Seller summary fetched successfully",
      "summary",
      ordersSummary
    );
  } catch (error) {
    logger.error("Error fetching seller summary:", err);
    return responseError(res, 500, "Internal server error");
  }
};

const ALLOWED_INTERNAL_STATUS_FILTERS = new Set([
  "Waiting",
  "Pending",
  "Preparing",
  "Delivering",
  "Completed",
  "Cancelled",
  "active",
  "paid",
]);

const parseInternalSellerQuery = (req) => {
  const sellerId = Number.parseInt(req.params.sellerId, 10);
  if (!Number.isInteger(sellerId) || sellerId <= 0) {
    return { error: "Invalid sellerId" };
  }

  const { startDate, endDate, dateField, status, limit } = req.query || {};
  const resolvedDateField =
    dateField === "updated_at" ? "updated_at" : "created_at";

  let parsedStart = null;
  if (typeof startDate === "string" && startDate.trim()) {
    const d = new Date(startDate);
    if (Number.isNaN(d.getTime())) {
      return { error: "Invalid startDate" };
    }
    parsedStart = d.toISOString();
  }

  let parsedEnd = null;
  if (typeof endDate === "string" && endDate.trim()) {
    const d = new Date(endDate);
    if (Number.isNaN(d.getTime())) {
      return { error: "Invalid endDate" };
    }
    parsedEnd = d.toISOString();
  }

  let resolvedStatus = null;
  if (typeof status === "string" && status.trim()) {
    if (!ALLOWED_INTERNAL_STATUS_FILTERS.has(status.trim())) {
      return { error: "Invalid status filter" };
    }
    resolvedStatus = status.trim();
  }

  const parsedLimit = Number.parseInt(limit, 10);
  const resolvedLimit =
    Number.isInteger(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, 25)
      : 10;

  return {
    sellerId,
    startDate: parsedStart,
    endDate: parsedEnd,
    dateField: resolvedDateField,
    status: resolvedStatus,
    limit: resolvedLimit,
  };
};

export const getInternalSellerOrderStatsController = async (req, res) => {
  if (req.user?.role !== "internal_service") {
    return responseError(res, 403, "Forbidden: internal service access only");
  }

  const parsed = parseInternalSellerQuery(req);
  if (parsed.error) {
    return responseError(res, 400, parsed.error);
  }

  try {
    const stats = await getInternalSellerOrderStatsService({
      sellerId: parsed.sellerId,
      startDate: parsed.startDate,
      endDate: parsed.endDate,
      dateField: parsed.dateField,
    });

    return responseSuccess(
      res,
      200,
      "Seller order stats fetched successfully",
      "stats",
      stats
    );
  } catch (error) {
    logger.error("Error fetching internal seller order stats:", error);
    return responseError(res, 500, "Internal server error");
  }
};

export const getInternalSellerOrdersController = async (req, res) => {
  if (req.user?.role !== "internal_service") {
    return responseError(res, 403, "Forbidden: internal service access only");
  }

  const parsed = parseInternalSellerQuery(req);
  if (parsed.error) {
    return responseError(res, 400, parsed.error);
  }

  try {
    const orders = await getInternalSellerOrdersService({
      sellerId: parsed.sellerId,
      status: parsed.status,
      startDate: parsed.startDate,
      endDate: parsed.endDate,
      dateField: parsed.dateField,
      limit: parsed.limit,
    });

    return responseSuccess(
      res,
      200,
      "Seller orders fetched successfully",
      "orders",
      orders
    );
  } catch (error) {
    logger.error("Error fetching internal seller orders:", error);
    return responseError(res, 500, "Internal server error");
  }
};
