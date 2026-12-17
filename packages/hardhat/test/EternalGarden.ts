import { expect } from "chai";
import { ContractFactory, id } from "ethers";
import { network } from "hardhat";
import type { Abi_EternalGarden } from "../generated/abis/EternalGarden.js";
import type { EternalGarden } from "../types/ethers-contracts/EternalGarden.js";
import { loadAndExecuteDeploymentsFromFiles } from "../rocketh/environment.js";
import { artifacts } from "../rocketh/deploy.js";

const { provider, networkHelpers, ethers } = await network.create();

const WINDOW = 90;
const CIPHER_HASH = id("encrypted-capsule");
const META_HASH = id("public-metadata");
const SECOND_HASH = id("second-capsule");
const THIRD_HASH = id("third-capsule");
const VAULT_COMMITMENT = id("vault-commitment");
const RECIPIENT_HASH = id("recipient-hash");
const KEY_HASH = id("key-hash");
const NEXT_COMMITMENT = id("next-vault-commitment");
const ZERO_HASH = `0x${"00".repeat(32)}`;

async function deployFixture() {
  const env = await loadAndExecuteDeploymentsFromFiles({ provider });
  const { address, abi } = env.get<Abi_EternalGarden>("EternalGarden");
  const eternalGarden = (await ethers.getContractAt(abi, address)) as unknown as EternalGarden;
  return { env, eternalGarden };
}

async function expireCurrentWindow(ownerAddress: string, garden: EternalGarden) {
  const deadline = await garden.deadlineOf(ownerAddress);
  await networkHelpers.time.increaseTo(Number(deadline) + 1);
  return deadline;
}

describe("EternalGarden", function () {
  describe("constructor", function () {
    it("rejects a zero inactivity window", async function () {
      const [deployer] = await ethers.getSigners();
      const factory = new ContractFactory(artifacts.EternalGarden.abi, artifacts.EternalGarden.bytecode, deployer);

      await expect(factory.deploy(0)).to.be.revertedWithCustomError(factory, "InvalidInactivityWindow");
    });
  });

  describe("plant", function () {
    it("creates the first flower with an initial heartbeat", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();
      const latest = BigInt(await networkHelpers.time.latest());

      await expect(eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH))
        .to.emit(eternalGarden, "GardenPlanted")
        .withArgs(owner.address, 0n, CIPHER_HASH, META_HASH, latest + 1n)
        .and.to.emit(eternalGarden, "Heartbeat")
        .withArgs(owner.address, 1, latest + 1n);

      const garden = await eternalGarden.gardenOf(owner.address);
      expect(garden.flowerCount).to.equal(1n);
      expect(garden.heartbeatCount).to.equal(1);

      const flower = await eternalGarden.flowerOf(owner.address, 0n);
      expect(flower.cipherHash).to.equal(CIPHER_HASH);
      expect(flower.publicMetaHash).to.equal(META_HASH);
      expect(flower.plantedAt).to.equal(latest + 1n);
      expect(flower.state).to.equal(1n); // GROWING
      expect(await eternalGarden.deadlineOf(owner.address)).to.equal(latest + 1n + BigInt(WINDOW));
    });

    it("rejects a zero cipher hash", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await expect(eternalGarden.connect(owner).plant(ZERO_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH)).to.be.revertedWithCustomError(
        eternalGarden,
        "EmptyCipherHash",
      );
    });

    it("allows several flowers to grow at once under one garden", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await eternalGarden.connect(owner).plant(SECOND_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);

      const garden = await eternalGarden.gardenOf(owner.address);
      expect(garden.flowerCount).to.equal(2n);
      expect(garden.heartbeatCount).to.equal(2);

      const flowers = await eternalGarden.flowersOf(owner.address);
      expect(flowers.length).to.equal(2);
      expect(flowers[0]?.cipherHash).to.equal(CIPHER_HASH);
      expect(flowers[1]?.cipherHash).to.equal(SECOND_HASH);
      expect(flowers[1]?.state).to.equal(1n); // GROWING
    });

    it("rejects a new flower once the shared heartbeat window has expired", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      const deadline = await expireCurrentWindow(owner.address, eternalGarden);

      await expect(eternalGarden.connect(owner).plant(SECOND_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH))
        .to.be.revertedWithCustomError(eternalGarden, "GardenExpired")
        .withArgs(deadline);
    });

    it("accepts a new flower exactly at the deadline", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      const deadline = await eternalGarden.deadlineOf(owner.address);
      await networkHelpers.time.setNextBlockTimestamp(Number(deadline));

      await eternalGarden.connect(owner).plant(SECOND_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH, {
        gasLimit: 300_000n,
      });
      expect((await eternalGarden.gardenOf(owner.address)).flowerCount).to.equal(2n);
    });

    it("starts a fresh cycle after every previous flower is ETERNAL", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await eternalGarden.connect(owner).plant(SECOND_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expireCurrentWindow(owner.address, eternalGarden);
      await eternalGarden.connect(witness).sealEternally(owner.address, 0n);
      await eternalGarden.connect(witness).sealEternally(owner.address, 1n);

      const latest = BigInt(await networkHelpers.time.latest());
      await expect(eternalGarden.connect(owner).plant(THIRD_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH))
        .to.emit(eternalGarden, "GardenPlanted")
        .withArgs(owner.address, 2n, THIRD_HASH, META_HASH, latest + 1n);

      const flowers = await eternalGarden.flowersOf(owner.address);
      expect(flowers.length).to.equal(3);
      expect(flowers[0]?.state).to.equal(2n); // ETERNAL
      expect(flowers[1]?.state).to.equal(2n); // ETERNAL
      expect(flowers[2]?.state).to.equal(1n); // GROWING
      expect(await eternalGarden.deadlineOf(owner.address)).to.equal(latest + 1n + BigInt(WINDOW));
    });

    it("registers escrow metadata in the same plant transaction", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await expect(
        eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, VAULT_COMMITMENT, RECIPIENT_HASH, KEY_HASH),
      )
        .to.emit(eternalGarden, "VaultRegistered")
        .withArgs(owner.address, 0n, VAULT_COMMITMENT, RECIPIENT_HASH);

      const flower = await eternalGarden.flowerOf(owner.address, 0n);
      expect(flower.vaultCommitment).to.equal(VAULT_COMMITMENT);
      expect(flower.recipientHash).to.equal(RECIPIENT_HASH);
      expect(flower.keyHash).to.equal(KEY_HASH);
    });
  });

  describe("heartbeat", function () {
    it("refreshes the shared deadline and increments the count", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await networkHelpers.time.increase(30);

      const tx = await eternalGarden.connect(owner).heartbeat();
      await expect(tx)
        .to.emit(eternalGarden, "Heartbeat")
        .withArgs(owner.address, 2, await networkHelpers.time.latest());

      expect((await eternalGarden.gardenOf(owner.address)).heartbeatCount).to.equal(2);
      expect(await eternalGarden.deadlineOf(owner.address)).to.equal(
        BigInt(await networkHelpers.time.latest()) + BigInt(WINDOW),
      );
    });

    it("is allowed exactly at the deadline", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      const deadline = await eternalGarden.deadlineOf(owner.address);
      await networkHelpers.time.setNextBlockTimestamp(Number(deadline));

      await eternalGarden.connect(owner).heartbeat({ gasLimit: 100_000n });
      expect((await eternalGarden.gardenOf(owner.address)).heartbeatCount).to.equal(2);
    });

    it("reverts after the deadline", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      const deadline = await expireCurrentWindow(owner.address, eternalGarden);

      await expect(eternalGarden.connect(owner).heartbeat())
        .to.be.revertedWithCustomError(eternalGarden, "GardenExpired")
        .withArgs(deadline);
    });

    it("requires at least one growing flower", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await expect(eternalGarden.connect(owner).heartbeat()).to.be.revertedWithCustomError(
        eternalGarden,
        "GardenNotGrowing",
      );

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expireCurrentWindow(owner.address, eternalGarden);
      await eternalGarden.connect(witness).sealEternally(owner.address, 0n);

      await expect(eternalGarden.connect(owner).heartbeat()).to.be.revertedWithCustomError(
        eternalGarden,
        "GardenNotGrowing",
      );
    });
  });

  describe("setVault", function () {
    it("registers escrow metadata for a flower", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expect(eternalGarden.connect(owner).setVault(0n, VAULT_COMMITMENT, RECIPIENT_HASH, KEY_HASH))
        .to.emit(eternalGarden, "VaultRegistered")
        .withArgs(owner.address, 0n, VAULT_COMMITMENT, RECIPIENT_HASH);

      const flower = await eternalGarden.flowerOf(owner.address, 0n);
      expect(flower.vaultCommitment).to.equal(VAULT_COMMITMENT);
      expect(flower.recipientHash).to.equal(RECIPIENT_HASH);
      expect(flower.keyHash).to.equal(KEY_HASH);
    });

    it("rejects an empty commitment", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expect(
        eternalGarden.connect(owner).setVault(0n, ZERO_HASH, RECIPIENT_HASH, KEY_HASH),
      ).to.be.revertedWithCustomError(eternalGarden, "EmptyVaultCommitment");
    });

    it("rejects an unknown flower id", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expect(
        eternalGarden.connect(owner).setVault(1n, VAULT_COMMITMENT, RECIPIENT_HASH, KEY_HASH),
      ).to.be.revertedWithCustomError(eternalGarden, "FlowerNotFound");
    });

    it("keeps escrow metadata independent per flower and allows replacing before sealing", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await eternalGarden.connect(owner).plant(SECOND_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await eternalGarden.connect(owner).setVault(0n, VAULT_COMMITMENT, RECIPIENT_HASH, KEY_HASH);
      await eternalGarden.connect(owner).setVault(1n, NEXT_COMMITMENT, RECIPIENT_HASH, KEY_HASH);
      await eternalGarden.connect(owner).setVault(0n, NEXT_COMMITMENT, RECIPIENT_HASH, KEY_HASH);

      const flowers = await eternalGarden.flowersOf(owner.address);
      expect(flowers[0]?.vaultCommitment).to.equal(NEXT_COMMITMENT);
      expect(flowers[1]?.vaultCommitment).to.equal(NEXT_COMMITMENT);
    });

    it("rejects escrow changes once the flower is ETERNAL", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expireCurrentWindow(owner.address, eternalGarden);
      await eternalGarden.connect(witness).sealEternally(owner.address, 0n);

      await expect(
        eternalGarden.connect(owner).setVault(0n, VAULT_COMMITMENT, RECIPIENT_HASH, KEY_HASH),
      ).to.be.revertedWithCustomError(eternalGarden, "FlowerNotGrowing");
    });
  });

  describe("sealEternally", function () {
    it("reverts before the deadline", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      const deadline = await eternalGarden.deadlineOf(owner.address);

      await expect(eternalGarden.connect(witness).sealEternally(owner.address, 0n))
        .to.be.revertedWithCustomError(eternalGarden, "GardenStillAlive")
        .withArgs(deadline);
    });

    it("rejects a zero owner", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, , witness] = await ethers.getSigners();

      await expect(
        eternalGarden.connect(witness).sealEternally("0x0000000000000000000000000000000000000000", 0n),
      ).to.be.revertedWithCustomError(eternalGarden, "InvalidOwner");
    });

    it("rejects an unknown flower id", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expireCurrentWindow(owner.address, eternalGarden);

      await expect(eternalGarden.connect(witness).sealEternally(owner.address, 5n)).to.be.revertedWithCustomError(
        eternalGarden,
        "FlowerNotFound",
      );
    });

    it("seals only the requested flower and lets anyone trigger it after the deadline", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await eternalGarden.connect(owner).plant(SECOND_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expireCurrentWindow(owner.address, eternalGarden);

      const tx = await eternalGarden.connect(witness).sealEternally(owner.address, 0n);
      await expect(tx)
        .to.emit(eternalGarden, "GardenEternallySealed")
        .withArgs(owner.address, 0n, witness.address, await networkHelpers.time.latest());

      const flowers = await eternalGarden.flowersOf(owner.address);
      expect(flowers[0]?.state).to.equal(2n); // ETERNAL
      expect(flowers[0]?.sealedAt).to.equal(await networkHelpers.time.latest());
      expect(flowers[1]?.state).to.equal(1n); // still GROWING

      await eternalGarden.connect(witness).sealEternally(owner.address, 1n);
      expect((await eternalGarden.flowerOf(owner.address, 1n)).state).to.equal(2n);
    });

    it("rejects sealing the same flower twice", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expireCurrentWindow(owner.address, eternalGarden);
      await eternalGarden.connect(witness).sealEternally(owner.address, 0n);

      await expect(
        eternalGarden.connect(witness).sealEternally(owner.address, 0n),
      ).to.be.revertedWithCustomError(eternalGarden, "FlowerNotGrowing");
    });
  });

  describe("views", function () {
    it("tracks canSeal and isRevealable boundaries per flower", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await eternalGarden.connect(owner).plant(SECOND_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);

      expect(await eternalGarden.canSeal(owner.address, 0n)).to.equal(false);
      expect(await eternalGarden.isRevealable(owner.address, 0n)).to.equal(false);
      expect(await eternalGarden.isRevealable(owner.address, 99n)).to.equal(false);

      const deadline = await eternalGarden.deadlineOf(owner.address);
      await networkHelpers.time.increaseTo(Number(deadline));
      expect(await eternalGarden.canSeal(owner.address, 0n)).to.equal(false);
      expect(await eternalGarden.isRevealable(owner.address, 0n)).to.equal(false);

      await networkHelpers.time.increaseTo(Number(deadline) + 1);
      expect(await eternalGarden.canSeal(owner.address, 0n)).to.equal(true);
      expect(await eternalGarden.isRevealable(owner.address, 0n)).to.equal(true);

      await eternalGarden.connect(witness).sealEternally(owner.address, 0n);
      expect(await eternalGarden.canSeal(owner.address, 0n)).to.equal(false);
      expect(await eternalGarden.isRevealable(owner.address, 0n)).to.equal(true);
      expect(await eternalGarden.hasGrowing(owner.address)).to.equal(true);
    });
  });

  describe("sealExpired", function () {
    it("seals every growing flower in one transaction", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await eternalGarden.connect(owner).plant(SECOND_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expireCurrentWindow(owner.address, eternalGarden);

      const tx = await eternalGarden.connect(witness).sealExpired(owner.address);
      const latest = await networkHelpers.time.latest();
      await expect(tx).to.emit(eternalGarden, "GardenEternallySealed").withArgs(owner.address, 0n, witness.address, latest);
      await expect(tx).to.emit(eternalGarden, "GardenEternallySealed").withArgs(owner.address, 1n, witness.address, latest);

      const flowers = await eternalGarden.flowersOf(owner.address);
      expect(flowers[0]?.state).to.equal(2n);
      expect(flowers[1]?.state).to.equal(2n);
      expect(await eternalGarden.hasGrowing(owner.address)).to.equal(false);
      expect(await eternalGarden.canSeal(owner.address, 0n)).to.equal(false);
    });

    it("reverts before the deadline", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      const deadline = await eternalGarden.deadlineOf(owner.address);

      await expect(eternalGarden.connect(witness).sealExpired(owner.address))
        .to.be.revertedWithCustomError(eternalGarden, "GardenStillAlive")
        .withArgs(deadline);
    });

    it("requires at least one growing flower", async function () {
      const { eternalGarden } = await networkHelpers.loadFixture(deployFixture);
      const [, owner, witness] = await ethers.getSigners();

      await expect(eternalGarden.connect(witness).sealExpired(owner.address)).to.be.revertedWithCustomError(
        eternalGarden,
        "GardenNotGrowing",
      );

      await eternalGarden.connect(owner).plant(CIPHER_HASH, META_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH);
      await expireCurrentWindow(owner.address, eternalGarden);
      await eternalGarden.connect(witness).sealExpired(owner.address);

      await expect(eternalGarden.connect(witness).sealExpired(owner.address)).to.be.revertedWithCustomError(
        eternalGarden,
        "GardenNotGrowing",
      );
    });
  });
});
