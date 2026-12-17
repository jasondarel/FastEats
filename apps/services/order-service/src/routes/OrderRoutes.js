import express from "express";
import {
  createOrderController,
  getOrderByIdController,
  updateOrder,
  deleteOrder,
  cancelOrderController,
  completeOrderController,
  payOrderController,
  thanksController,
  checkMidtransStatusController,
  saveSnapTokenController,
  getSnapTokenController,
  getOrdersByRestaurantIdController,
  getRestaurantOrderController,
  getRestaurantDashboardByRestaurantIdController,
  createCartController,
  createCartItemController,
  deleteCartItemController,
  getCartController,
  deleteCartController,
  checkoutCartController,
  getCartItemsController,
  getAllOrdersWithItemsController,
  getOrderWithItemsByOrderIdController,
  deliverOrderController,
  updateCartItemQuantityController,
  getTTLOrderController,
  getSellerSummaryController,
  getHealthController,
  getInternalSellerOrderStatsController,
  getInternalSellerOrdersController,
} from "../controllers/OrderController.js";
import authMiddleware from "../middleware/authMiddleware.js";

const router = express.Router();

router.get("/health", getHealthController);

router.get("/orders", authMiddleware, getAllOrdersWithItemsController);
router.get("/order/:order_id", authMiddleware, getOrderByIdController);
router.get(
  "/orders-by-restaurant",
  authMiddleware,
  getOrdersByRestaurantIdController
);
router.post("/order", authMiddleware, createOrderController);
router.put("/orders/:order_id", authMiddleware, updateOrder);
router.delete("/orders/:order_id", authMiddleware, deleteOrder);
router.patch("/cancel-order/:order_id", authMiddleware, cancelOrderController);
router.patch(
  "/complete-order/:order_id",
  authMiddleware,
  completeOrderController
);
router.patch(
  "/deliver-order/:order_id",
  authMiddleware,
  deliverOrderController
);
router.post("/pay-order", payOrderController);
router.get("/thanks", thanksController);
router.get("/check-midtrans-status", authMiddleware, checkMidtransStatusController);
router.post("/save-snap-token", authMiddleware, saveSnapTokenController);
router.get("/snap/:order_id", authMiddleware, getSnapTokenController);
router.get(
  "/restaurant-dashboard",
  authMiddleware,
  getRestaurantDashboardByRestaurantIdController
);
router.get(
  "/restaurant-order/:order_id",
  authMiddleware,
  getRestaurantOrderController
);
router.get("/cart/:cart_id", authMiddleware, getCartController);
router.post("/cart", authMiddleware, createCartController);
router.delete("/cart/:restaurant_id", authMiddleware, deleteCartController);
router.post("/cart-item", authMiddleware, createCartItemController);
router.put("/cart-item/:menu_id", authMiddleware, updateCartItemQuantityController);
router.get("/cart-item", authMiddleware, getCartItemsController);
router.delete("/cart-item/:menu_id", authMiddleware, deleteCartItemController);
router.post("/checkout-cart/:cart_id", authMiddleware, checkoutCartController);
router.get(
  "/order-items/:order_id",
  authMiddleware,
  getOrderWithItemsByOrderIdController
);
router.get("/ttl-order/:order_id", authMiddleware, getTTLOrderController);
router.get("/seller/summary", authMiddleware, getSellerSummaryController);
router.get(
  "/internal/seller/:sellerId/order-stats",
  authMiddleware,
  getInternalSellerOrderStatsController
);
router.get(
  "/internal/seller/:sellerId/orders",
  authMiddleware,
  getInternalSellerOrdersController
);

export default router;
