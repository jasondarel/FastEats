import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");
const toServiceUrl = (rel) => pathToFileURL(path.join(serviceRoot, rel)).href;

const existingRestaurants = new Set();
const existingMenus = new Set();

await mock.module(toServiceUrl("src/service/restaurantService.js"), {
  exports: {
    isRestaurantAvailableByName: async (name) => existingRestaurants.has(name),
    isRestaurantAvailableByNameId: async (name) => existingRestaurants.has(name),
  },
});

await mock.module(toServiceUrl("src/service/menuService.js"), {
  exports: {
    isMenuAvailable: async (name) => existingMenus.has(name),
  },
});

const { validateCreateRestaurantRequest } = await import(
  toServiceUrl("src/validator/restaurantValidators.js")
);
const { validateCreateMenuRequest } = await import(
  toServiceUrl("src/validator/menuValidator.js")
);

beforeEach(() => {
  existingRestaurants.clear();
  existingMenus.clear();
});

test("validateCreateRestaurantRequest checks required fields, address length, and duplicate names", async () => {
  existingRestaurants.add("Taken Resto");

  const invalid = await validateCreateRestaurantRequest({
    restaurantName: "Taken Resto",
    restaurantAddress: "Short",
  });
  assert.equal(invalid.restaurantName, "Restaurant name already exist");
  assert.ok(invalid.restaurantAddress);

  const valid = await validateCreateRestaurantRequest({
    restaurantName: "Fresh Resto",
    restaurantAddress: "Jl. Sudirman No. 123, Jakarta",
  });
  assert.deepEqual(valid, {});
});

test("validateCreateMenuRequest checks category enum, positive price, image, and duplicate name", async () => {
  existingMenus.add("Bakso");

  const invalid = await validateCreateMenuRequest({
    menuName: "Bakso",
    menuCategory: "InvalidCat",
    menuPrice: -500,
  });
  assert.equal(invalid.menuName, "Menu name already exist");
  assert.ok(invalid.menuImage);
  assert.ok(invalid.menuCategory);
  assert.ok(invalid.menuPrice);

  const valid = await validateCreateMenuRequest({
    menuName: "Mie Ayam",
    menuImage: "mie.png",
    menuCategory: "Food",
    menuPrice: 20000,
  });
  assert.deepEqual(valid, {});
});
