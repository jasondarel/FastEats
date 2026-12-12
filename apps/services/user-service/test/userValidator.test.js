import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serviceRoot = path.resolve(__dirname, "..");
const toServiceUrl = (rel) => pathToFileURL(path.join(serviceRoot, rel)).href;

const usersByEmail = new Map();
const passwordHashesById = new Map();

await mock.module(toServiceUrl("src/service/userService.js"), {
  exports: {
    getUserByEmailService: async (email) => usersByEmail.get(email) ?? null,
    getPasswordHashByIdService: async (id) => passwordHashesById.get(id) ?? null,
  },
});

const { validateRegisterRequest, validateResetPasswordRequest } = await import(
  toServiceUrl("src/validator/userValidator.js")
);
const { hashPassword } = await import(toServiceUrl("src/util/userUtil.js"));

beforeEach(() => {
  usersByEmail.clear();
  passwordHashesById.clear();
});

test("validateRegisterRequest catches short name, bad email, weak password, mismatch, and duplicate email", async () => {
  usersByEmail.set("taken@example.com", { id: 1, email: "taken@example.com" });

  const invalid = await validateRegisterRequest({
    name: "Bob",
    email: "not-an-email",
    password: "short",
    confirmPassword: "other",
  });

  assert.ok(invalid.name);
  assert.ok(invalid.email);
  assert.ok(invalid.password);
  assert.ok(invalid.confirmPassword);

  const dup = await validateRegisterRequest({
    name: "Alice Smith",
    email: "taken@example.com",
    password: "Password123",
    confirmPassword: "Password123",
  });
  assert.equal(dup.email, "Email already exist");

  const valid = await validateRegisterRequest({
    name: "Alice Smith",
    email: "alice@example.com",
    password: "Password123",
    confirmPassword: "Password123",
  });
  assert.deepEqual(valid, {});
});

test("validateResetPasswordRequest rejects reusing the old password", async () => {
  passwordHashesById.set(5, { password_hash: hashPassword("OldPass123") });

  const sameErrors = await validateResetPasswordRequest({
    userId: 5,
    password: "OldPass123",
    passwordConfirmation: "OldPass123",
  });
  assert.equal(sameErrors.password, "New password must be different from old password");

  const okErrors = await validateResetPasswordRequest({
    userId: 5,
    password: "NewPass123",
    passwordConfirmation: "NewPass123",
  });
  assert.deepEqual(okErrors, {});
});
