import { config, validateRequiredEnv, initEnv, resolveMetadataPinnerConfig } from "../config";
import * as creatorOnboarding from "../lib/creatorOnboarding";

describe("Environment Config Module (Issue #272)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe("validateRequiredEnv & initEnv", () => {
    it("requires a vault contract when persisted indexing is enabled", () => {
      process.env.ADMIN_SECRET_KEY = "test-admin-key";
      process.env.PROJECT_REGISTRY_CONTRACT_ID = "test-registry";
      process.env.VAULT_EVENT_INDEXER_ENABLED = "true";
      delete process.env.INVESTMENT_VAULT_CONTRACT_ID;

      expect(() => validateRequiredEnv()).toThrow(/INVESTMENT_VAULT_CONTRACT_ID/);

      process.env.INVESTMENT_VAULT_CONTRACT_ID = "test-vault";
      expect(() => validateRequiredEnv()).not.toThrow();
    });


    it("valid config -> loads successfully when required env vars are present", () => {
      process.env.ADMIN_SECRET_KEY = "test-secret-key";
      process.env.PROJECT_REGISTRY_CONTRACT_ID = "C1234567890";

      expect(() => validateRequiredEnv()).not.toThrow();
      const env = initEnv();
      expect(env).toBeDefined();
      expect(env.ADMIN_SECRET_KEY).toBe("test-secret-key");
      expect(env.PROJECT_REGISTRY_CONTRACT_ID).toBe("C1234567890");
    });

    it("missing ADMIN_SECRET_KEY -> throws clear error message", () => {
      delete process.env.ADMIN_SECRET_KEY;
      process.env.PROJECT_REGISTRY_CONTRACT_ID = "C1234567890";

      expect(() => validateRequiredEnv()).toThrow(
        /Missing required environment variable: ADMIN_SECRET_KEY/,
      );
    });

    it("missing PROJECT_REGISTRY_CONTRACT_ID -> throws clear error message", () => {
      process.env.ADMIN_SECRET_KEY = "test-secret-key";
      delete process.env.PROJECT_REGISTRY_CONTRACT_ID;

      expect(() => validateRequiredEnv()).toThrow(
        /Missing required environment variable: PROJECT_REGISTRY_CONTRACT_ID/,
      );
    });

    it("invalid STELLAR_NETWORK -> throws an actionable error message", () => {
      process.env.ADMIN_SECRET_KEY = "test-secret-key";
      process.env.PROJECT_REGISTRY_CONTRACT_ID = "C1234567890";
      process.env.STELLAR_NETWORK = "invalid-network";

      expect(() => validateRequiredEnv()).toThrow(/STELLAR_NETWORK/);
      expect(() => validateRequiredEnv()).toThrow(/testnet|mainnet/);
    });
  });

  describe("Optional environment variable defaults", () => {
    it("provides fallback defaults for optional configuration fields", async () => {
      delete process.env.STELLAR_NETWORK;
      delete process.env.RPC_URL;
      delete process.env.PORT;
      delete process.env.FRONTEND_URL;

      jest.resetModules();
      const freshConfig = (await import("../config")).config as typeof config;

      expect(freshConfig.STELLAR_NETWORK).toBe("testnet");
      expect(freshConfig.RPC_URL).toBe("https://soroban-testnet.stellar.org");
      expect(freshConfig.PORT).toBe(3001);
      expect(freshConfig.FRONTEND_URL).toBe("http://localhost:3000");
    });

    it("config initEnv returns default port and frontend url", () => {
      process.env.ADMIN_SECRET_KEY = "test-secret-key";
      process.env.PROJECT_REGISTRY_CONTRACT_ID = "C1234567890";

      const configEnv = initEnv();
      expect(configEnv.PORT).toBeDefined();
      expect(configEnv.FRONTEND_URL).toBeDefined();
    });
  });

  describe("Metadata pinner configuration & validation (#999)", () => {
    afterEach(() => {
      creatorOnboarding.setMetadataPinner(null);
    });

    it("allows production startup without enabling creator approvals", () => {
      process.env.ADMIN_SECRET_KEY = "test-secret-key";
      process.env.PROJECT_REGISTRY_CONTRACT_ID = "C1234567890";
      process.env.NODE_ENV = "production";
      delete process.env.METADATA_PINNER_URL;
      delete process.env.METADATA_PINNER_MODE;

      expect(() => validateRequiredEnv()).not.toThrow();
    });

    it("rejects METADATA_PINNER_MODE=deterministic in production", () => {
      process.env.ADMIN_SECRET_KEY = "test-secret-key";
      process.env.PROJECT_REGISTRY_CONTRACT_ID = "C1234567890";
      process.env.NODE_ENV = "production";
      process.env.METADATA_PINNER_MODE = "deterministic";
      process.env.METADATA_PINNER_URL = "https://pin.example.com/pin";

      expect(() => validateRequiredEnv()).toThrow(/deterministic.*not allowed in production/i);
    });

    it("rejects invalid METADATA_PINNER_URL and embedded credentials", () => {
      process.env.ADMIN_SECRET_KEY = "test-secret-key";
      process.env.PROJECT_REGISTRY_CONTRACT_ID = "C1234567890";
      process.env.NODE_ENV = "production";

      process.env.METADATA_PINNER_URL = "ftp://pin.example.com/pin";
      expect(() => validateRequiredEnv()).toThrow(/METADATA_PINNER_URL/);

      process.env.METADATA_PINNER_URL = "https://user:pass@pin.example.com/pin";
      expect(() => validateRequiredEnv()).toThrow(/METADATA_PINNER_URL/);

      process.env.METADATA_PINNER_URL = "http://pin.example.com/pin";
      expect(() => validateRequiredEnv()).toThrow(/must use HTTPS/);

      process.env.METADATA_PINNER_URL = "https://pin.example.com/pin";
      process.env.METADATA_PINNER_AUTH_TOKEN = "invalid token";
      expect(() => validateRequiredEnv()).toThrow(/METADATA_PINNER_AUTH_TOKEN/);
    });

    it("wires HttpMetadataPinner on initEnv when production config is valid", async () => {
      process.env.ADMIN_SECRET_KEY = "test-secret-key";
      process.env.PROJECT_REGISTRY_CONTRACT_ID = "C1234567890";
      process.env.NODE_ENV = "production";
      process.env.METADATA_PINNER_URL = "https://pin.example.com/pin";
      process.env.METADATA_PINNER_AUTH_TOKEN = "token-123";
      process.env.METADATA_PINNER_TIMEOUT_MS = "15000";

      // Earlier test calls jest.resetModules(); import from the active module registry.
      const freshConfig = await import("../config");
      const freshOnboarding = await import("../lib/creatorOnboarding");
      try {
        expect(() => freshConfig.validateRequiredEnv()).not.toThrow();
        const env = freshConfig.initEnv();
        expect(env.METADATA_PINNER_URL).toBe("https://pin.example.com/pin");
        expect(freshOnboarding.getMetadataPinner()).toBeInstanceOf(
          freshOnboarding.HttpMetadataPinner,
        );
      } finally {
        freshOnboarding.setMetadataPinner(null);
      }
    });

    it("preserves deterministic mode for test and deliberate local mode", () => {
      delete process.env.METADATA_PINNER_URL;
      delete process.env.METADATA_PINNER_MODE;
      expect(resolveMetadataPinnerConfig({ NODE_ENV: "test" }).mode).toBe("deterministic");
      expect(resolveMetadataPinnerConfig({ NODE_ENV: "development" }).mode).toBe("deterministic");
      expect(
        resolveMetadataPinnerConfig({
          NODE_ENV: "development",
          METADATA_PINNER_MODE: "deterministic",
          METADATA_PINNER_URL: "https://pin.example.com/pin",
        }).mode,
      ).toBe("deterministic");
    });

    it("rejects METADATA_PINNER_MODE=http without METADATA_PINNER_URL and invalid timeout", () => {
      expect(() =>
        resolveMetadataPinnerConfig({ NODE_ENV: "development", METADATA_PINNER_MODE: "http" }),
      ).toThrow(/METADATA_PINNER_URL/);

      expect(() =>
        resolveMetadataPinnerConfig({
          NODE_ENV: "development",
          METADATA_PINNER_TIMEOUT_MS: "0",
        }),
      ).toThrow(/METADATA_PINNER_TIMEOUT_MS/);
    });
  });
});
