import http from "http";
import https from "https";
import axios from "axios";

const INTERNAL_HTTP_TIMEOUT_MS = Number(
  process.env.INTERNAL_HTTP_TIMEOUT_MS || 5000
);

const internalHttpClient = axios.create({
  timeout: INTERNAL_HTTP_TIMEOUT_MS,
  httpAgent: new http.Agent({ keepAlive: true }),
  httpsAgent: new https.Agent({ keepAlive: true }),
});

const fetchWithLogging = async (url, token, warnMsg) => {
  try {
    const response = await internalHttpClient.get(url, {
      headers: {
        Authorization: token,
        "Content-Type": "application/json",
      },
    });
    return response.data;
  } catch (error) {
    return null;
  }
};

export const getUserInformation = async (url, userId, token, message=`User with ID ${userId} not found`) => {
    const userData = await fetchWithLogging(
        `${url}/user/user/${userId}`,
        token,
        message
    );
    return userData;
};

export const getRestaurantInformation = async (url, restaurantId, token, message=`Restaurant with restaurant ID ${restaurantId} not found`) => {
    const restaurantData = await fetchWithLogging(
        `${url}/restaurant/restaurant/${restaurantId}`,
        token,
        message
    );
    return restaurantData;
}

export const getRestaurantByOwnerIdInformation = async (url, ownerId, token, message=`Restaurant with owner ID ${ownerId} not found`) => {
    const restaurantData = await fetchWithLogging(
        `${url}/restaurant/restaurant-owner/${ownerId}`,
        token,
        message
    );
    return restaurantData;
}

export const getMenuInformation = async (url, menuId, token, message=`Menu with ID ${menuId} not found`) => {
    const menuData = await fetchWithLogging(
        `${url}/restaurant/menu-by-id/${menuId}`,
        token,
        message
    );
    return menuData;
}

export const getOrderInformation = async (url, orderId, token, message=`Order with ID ${orderId} not found`) => {
    const orderData = await fetchWithLogging(
        `${url}/order/order/${orderId}`,
        token,
        message
    );
    return orderData;
}