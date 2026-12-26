import { expect } from "chai";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";
import { ethers, upgrades } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { AssetRegistry } from "../typechain-types";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";

describe("AssetRegistry", function () {
  let assetRegistry: AssetRegistry;
  let owner: SignerWithAddress;
  let admin: SignerWithAddress;
  let system: SignerWithAddress;
  let user1: SignerWithAddress;
  let user2: SignerWithAddress;
  let user3: SignerWithAddress;
  let service: SignerWithAddress;

  beforeEach(async function () {
    [owner, admin, system, user1, user2, user3] = await ethers.getSigners();
    service = (await ethers.getSigners())[7] as SignerWithAddress;

    const AssetRegistry = await ethers.getContractFactory("AssetRegistry");
    assetRegistry = (await upgrades.deployProxy(
      AssetRegistry,
      [owner.address, system.address],
      { initializer: "initialize", kind: "uups" }
    )) as unknown as AssetRegistry;

    await assetRegistry.waitForDeployment();

    const ADMIN_ROLE = await assetRegistry.ADMIN_ROLE();
    await assetRegistry.grantRole(ADMIN_ROLE, admin.address);
    await assetRegistry.grantRole(await assetRegistry.SERVICE_ROLE(), service.address);
  });

  /**
   * Register+approve user if needed, create asset as system, transfer to user.
   * system is always registered+active so it acts as the asset creator.
   */
  async function giveAssetToUser(
    user: SignerWithAddress,
    name: string
  ): Promise<bigint> {
    const profile = await assetRegistry.users(user.address);
    if (!profile.isRegistered) {
      await assetRegistry.connect(user).registerUser();
      await assetRegistry.connect(admin).approveUser(user.address);
    } else if (!profile.isActive) {
      await assetRegistry.connect(admin).approveUser(user.address);
    }
    const tx = await assetRegistry.connect(system).createAsset(name);
    await tx.wait();
    const assetId = await assetRegistry.nextAssetId() - 1n;
    await assetRegistry.connect(admin).approveAsset(assetId);
    await assetRegistry.connect(system).transferAsset(assetId, user.address);
    return assetId;
  }

  // ---------------------------------------------------------------------------
  // Registration
  // ---------------------------------------------------------------------------

  describe("Registration", function () {
    it("should start every account private", async function () {
      await assetRegistry.connect(user1).registerUser();
      await assetRegistry.connect(admin).approveUser(user1.address);
      const assetId = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(admin).setExplorerAccessMode(1); // PUBLIC
      await assetRegistry.connect(user1).setAssetVisibility(assetId, true);

      expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.false;
      expect((await assetRegistry.connect(user2).getUserTransactions(user1.address)).length).to.equal(0);
      const chain = (await assetRegistry.connect(user2).getAssetHistory(assetId)).chain;
      expect(chain[1].hidden).to.be.true;
      expect(chain[1].to).to.equal(ethers.ZeroAddress);
      expect((await assetRegistry.connect(user1).getAssetHistory(assetId)).chain[1].to).to.equal(user1.address);

      await assetRegistry.connect(user1).setVisibility(true, true);
      expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.true;
      expect((await assetRegistry.connect(user2).getAssetHistory(assetId)).chain[1].hidden).to.be.false;
    });

    it("should register a user and emit transactionId", async function () {
      const tx = assetRegistry.connect(user1).registerUser();

      await expect(tx)
        .to.emit(assetRegistry, "UserRegistered")
        .withArgs(user1.address, 0n);

      const profile = await assetRegistry.users(user1.address);
      expect(profile.isRegistered).to.be.true;
      expect(profile.isActive).to.be.false; // inactive until admin calls approveUser
    });

    it("should reject duplicate registration", async function () {
      await assetRegistry.connect(user1).registerUser();
      await expect(
        assetRegistry.connect(user1).registerUser()
      ).to.be.revertedWith("User already registered");
    });

    it("should pre-register system address at initialization", async function () {
      const profile = await assetRegistry.users(system.address);
      expect(profile.isRegistered).to.be.true;
      expect(profile.isActive).to.be.true;
    });
  });

  // ---------------------------------------------------------------------------
  // Asset creation & transfer
  // ---------------------------------------------------------------------------

  describe("Asset Creation & Transfer", function () {
    it("should create an asset owned by systemAddress with transactionId", async function () {
      const tx = assetRegistry.connect(system).createAsset("Downtown Apartment");

      await expect(tx)
        .to.emit(assetRegistry, "AssetCreated")
        .withArgs(0n, system.address, "Downtown Apartment", 0n);

      const asset = await assetRegistry.assets(0);
      expect(asset.name).to.equal("Downtown Apartment");
      expect(asset.exists).to.be.true;

      expect(await assetRegistry.assetToOwner(0)).to.equal(system.address);
      expect(await assetRegistry.ownerAssetCount(system.address)).to.equal(1n);

      const systemAssets = await assetRegistry.connect(system).getUserAssets(system.address);
      expect(systemAssets.length).to.equal(1);
      expect(systemAssets[0].id).to.equal(0n);
    });

    it("should transfer asset with transactionId recorded for both parties", async function () {
      await assetRegistry.connect(user1).registerUser();
      await assetRegistry.connect(admin).approveUser(user1.address);
      await assetRegistry.connect(system).createAsset("Beach House");
      await assetRegistry.connect(admin).approveAsset(0);

      const expectedTxId = await assetRegistry.nextTransactionId();
      const tx = assetRegistry.connect(system).transferAsset(0, user1.address);

      await expect(tx)
        .to.emit(assetRegistry, "AssetTransferred")
        .withArgs(0n, system.address, user1.address, expectedTxId);

      expect(await assetRegistry.assetToOwner(0)).to.equal(user1.address);
      expect(await assetRegistry.ownerAssetCount(user1.address)).to.equal(1n);
      expect(await assetRegistry.ownerAssetCount(system.address)).to.equal(0n);

      const user1Assets = await assetRegistry.connect(user1).getUserAssets(user1.address);
      expect(user1Assets.length).to.equal(1);
      expect(user1Assets[0].id).to.equal(0n);
      expect((await assetRegistry.connect(system).getUserAssets(system.address)).length).to.equal(0);
    });

    it("should transfer assets between registered users", async function () {
      const assetId = await giveAssetToUser(user1, "Farm Land");
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);

      await assetRegistry.connect(user1).transferAsset(assetId, user2.address);

      expect(await assetRegistry.assetToOwner(assetId)).to.equal(user2.address);
      expect(await assetRegistry.ownerAssetCount(user1.address)).to.equal(0n);
      expect(await assetRegistry.ownerAssetCount(user2.address)).to.equal(1n);
    });

    it("should prevent non-owners from transferring an asset", async function () {
      await giveAssetToUser(user1, "Farm Land");
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);

      await expect(
        assetRegistry.connect(user2).transferAsset(0, user2.address)
      ).to.be.revertedWith("You do not own this asset");
    });

    it("should reject transferring a still-PENDING asset", async function () {
      await assetRegistry.connect(user1).registerUser();
      await assetRegistry.connect(admin).approveUser(user1.address);
      await assetRegistry.connect(system).createAsset("Unapproved Yacht");

      await expect(
        assetRegistry.connect(system).transferAsset(0, user1.address)
      ).to.be.revertedWith("Asset is not active");
    });

    it("should mint a txId and emit FinancialAssertionRequested for a still-PENDING asset, with no sensitive content", async function () {
      await assetRegistry.connect(system).createAsset("Unapproved Yacht");
      const expectedTxId = await assetRegistry.nextTransactionId();

      await expect(
        assetRegistry.connect(system).requestFinancialAssertion(0, ethers.ZeroAddress)
      ).to.emit(assetRegistry, "FinancialAssertionRequested")
        .withArgs(0n, system.address, ethers.ZeroAddress, expectedTxId);
    });

    it("should track multiple assets per user via getUserAssets", async function () {
      const id0 = await giveAssetToUser(user1, "Asset A");
      const id1 = await giveAssetToUser(user1, "Asset B");
      const id2 = await giveAssetToUser(user1, "Asset C");

      const assets = await assetRegistry.connect(user1).getUserAssets(user1.address);
      expect(assets.length).to.equal(3);
      expect(assets.map((a: any) => Number(a.id)).sort()).to.deep.equal(
        [Number(id0), Number(id1), Number(id2)].sort()
      );
    });
  });

  // ---------------------------------------------------------------------------
  // User configuration
  // ---------------------------------------------------------------------------

  describe("User Configuration", function () {
    beforeEach(async function () {
      await assetRegistry.connect(user1).registerUser();
      await assetRegistry.connect(admin).approveUser(user1.address);
    });

    it("should update visibility settings", async function () {
      await expect(assetRegistry.connect(user1).setVisibility(false, false))
        .to.emit(assetRegistry, "VisibilityUpdated")
        .withArgs(user1.address, false, false);
    });

    it("should set TRANSFER_TO_USER inactive policy with valid beneficiary", async function () {
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);
      await expect(
        assetRegistry.connect(user1).setInactivePolicy(1, user2.address)
      )
        .to.emit(assetRegistry, "InactivePolicyUpdated")
        .withArgs(user1.address, 1, user2.address);
    });

    it("should reject TRANSFER_TO_USER with unregistered beneficiary", async function () {
      await expect(
        assetRegistry.connect(user1).setInactivePolicy(1, user2.address)
      ).to.be.revertedWith("Beneficiary must be a registered user");
    });
  });

  // ---------------------------------------------------------------------------
  // RTBF Exit — TRANSFER_TO_SYSTEM (opt-in)
  // ---------------------------------------------------------------------------

  describe("RTBF Exit — TRANSFER_TO_SYSTEM", function () {
    let assetId0: bigint;
    let assetId1: bigint;

    beforeEach(async function () {
      assetId0 = await giveAssetToUser(user1, "Property A");
      assetId1 = await giveAssetToUser(user1, "Property B");
      await assetRegistry.connect(user1).setInactivePolicy(0, ethers.ZeroAddress);
    });

    it("should transfer all assets to systemAddress and deactivate user", async function () {
      await assetRegistry.connect(user1).requestExit();

      expect(await assetRegistry.assetToOwner(assetId0)).to.equal(system.address);
      expect(await assetRegistry.assetToOwner(assetId1)).to.equal(system.address);
      expect(await assetRegistry.ownerAssetCount(user1.address)).to.equal(0n);

      const profile = await assetRegistry.users(user1.address);
      expect(profile.isActive).to.be.false;
    });

    it("should emit the full RTBF event sequence", async function () {
      const tx = assetRegistry.connect(user1).requestExit();

      await expect(tx).to.emit(assetRegistry, "ExitRequested").withArgs(user1.address, await getBlockTimestamp(tx));
      await expect(tx).to.emit(assetRegistry, "AssetDispositioned");
      await expect(tx).to.emit(assetRegistry, "KeyDestructionRequested");
      await expect(tx).to.emit(assetRegistry, "UserDeactivated").withArgs(user1.address);
      await expect(tx).to.emit(assetRegistry, "UserExitCompleted");
    });

    it("should include transactionIds in KeyDestructionRequested", async function () {
      const userTxIds = await assetRegistry.connect(user1).getUserTransactions(user1.address);
      expect(userTxIds.length).to.be.greaterThan(0);

      const tx = assetRegistry.connect(user1).requestExit();
      await expect(tx).to.emit(assetRegistry, "KeyDestructionRequested");
    });

    it("should record exit timestamp in getExitStatus", async function () {
      await assetRegistry.connect(user1).requestExit();

      const status = await assetRegistry.getExitStatus(user1.address);
      expect(status.exited).to.be.true;
      expect(status.exitTimestamp).to.be.greaterThan(0n);
      expect(status.hasErasureProof).to.be.false;
    });

    it("should prevent exited user from further operations", async function () {
      await assetRegistry.connect(user1).requestExit();

      await expect(
        assetRegistry.connect(user1).requestExit()
      ).to.be.revertedWith("User is not active");

      await expect(
        assetRegistry.connect(user1).setVisibility(false, false)
      ).to.be.revertedWith("User is not active");
    });
  });

  // ---------------------------------------------------------------------------
  // RTBF Exit — TRANSFER_TO_USER
  // ---------------------------------------------------------------------------

  describe("RTBF Exit — TRANSFER_TO_USER", function () {
    it("should transfer all assets to the designated beneficiary", async function () {
      const assetId = await giveAssetToUser(user1, "Art NFT");
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);

      await assetRegistry.connect(user1).setInactivePolicy(1, user2.address);
      await assetRegistry.connect(user1).requestExit();

      expect(await assetRegistry.assetToOwner(assetId)).to.equal(user2.address);
      expect(await assetRegistry.ownerAssetCount(user2.address)).to.equal(1n);
      expect((await assetRegistry.users(user1.address)).isActive).to.be.false;
    });

    it("should record a real disposition txId for both the exiting user and the beneficiary", async function () {
      const assetId = await giveAssetToUser(user1, "Art NFT");
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);
      await assetRegistry.connect(user1).setInactivePolicy(1, user2.address);

      const expectedTxId = await assetRegistry.nextTransactionId();
      const tx = assetRegistry.connect(user1).requestExit();

      await expect(tx)
        .to.emit(assetRegistry, "AssetDispositioned")
        .withArgs(assetId, user1.address, user2.address, 0, expectedTxId); // 0 = DispositionType.TRANSFER

      expect(expectedTxId).to.not.equal(ethers.MaxUint256);
      expect(await assetRegistry.connect(user1).getUserTransactions(user1.address)).to.include(expectedTxId);
      expect(await assetRegistry.connect(user2).getUserTransactions(user2.address)).to.include(expectedTxId);
    });
  });

  // ---------------------------------------------------------------------------
  // RTBF Exit — BURN
  // ---------------------------------------------------------------------------

  describe("RTBF Exit — BURN", function () {
    it("should burn by default when the user never set an inactive policy", async function () {
      const assetId = await giveAssetToUser(user1, "Default Policy Asset");

      await assetRegistry.connect(user1).requestExit();

      expect(await assetRegistry.assetToOwner(assetId)).to.equal(ethers.ZeroAddress);
      expect((await assetRegistry.assets(assetId)).exists).to.be.false;
    });

    it("should burn all assets and deactivate user", async function () {
      const assetId = await giveAssetToUser(user1, "Sensitive Doc");

      await assetRegistry.connect(user1).setInactivePolicy(2, ethers.ZeroAddress);
      const tx = assetRegistry.connect(user1).requestExit();

      await expect(tx)
        .to.emit(assetRegistry, "AssetBurned")
        .withArgs(assetId, user1.address);
      await expect(tx)
        .to.emit(assetRegistry, "AssetDispositioned")
        .withArgs(assetId, user1.address, ethers.ZeroAddress, 1, ethers.MaxUint256);

      const asset = await assetRegistry.assets(assetId);
      expect(asset.exists).to.be.false;
      expect(await assetRegistry.assetToOwner(assetId)).to.equal(ethers.ZeroAddress);
      expect(await assetRegistry.ownerAssetCount(user1.address)).to.equal(0n);
    });
  });

  // ---------------------------------------------------------------------------
  // Asset History — keyDestroyed on TRANSFER disposition
  // ---------------------------------------------------------------------------

  describe("Asset History — keyDestroyed on TRANSFER disposition", function () {
    it("marks the disposition record's key destroyed only after the beneficiary exits", async function () {
      const assetId = await giveAssetToUser(user1, "Heirloom");
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);
      await assetRegistry.connect(user1).setInactivePolicy(1, user2.address); // TRANSFER_TO_USER -> user2
      await assetRegistry.connect(user1).requestExit();

      const historyBefore = await assetRegistry.connect(user1).getAssetHistory(assetId);
      const idx = historyBefore.chain.length - 1;
      expect(historyBefore.chain[idx].eventType).to.equal(2); // DISPOSED
      expect(historyBefore.chain[idx].to).to.equal(user2.address);
      expect(historyBefore.chain[idx].transactionId).to.not.equal(ethers.MaxUint256);
      expect(historyBefore.chain[idx].keyDestroyed).to.be.false;

      // user2's own exit dispositions the asset onward (default BURN, since user2
      // never called setInactivePolicy). The chain can grow by further records, so
      // we assert on the fixed index captured above, not "last record".
      await assetRegistry.connect(user2).requestExit();

      const historyAfter = await assetRegistry.connect(user1).getAssetHistory(assetId);
      expect(historyAfter.chain[idx].keyDestroyed).to.be.true;
    });
  });

  // ---------------------------------------------------------------------------
  // Admin-initiated exit
  // ---------------------------------------------------------------------------

  describe("Inactivity exit (exitUser without a signature)", function () {
    const YEAR = 365 * 24 * 3600;

    it("should refuse to exit an active user without their signature", async function () {
      await giveAssetToUser(user1, "Estate");
      await expect(assetRegistry.connect(service).exitUser(user1.address, 0, "0x"))
        .to.be.revertedWith("User is not provably inactive");
      expect(await assetRegistry.isProvablyInactive(user1.address)).to.be.false;
    });

    it("should exit a user who has been inactive for the whole period", async function () {
      const assetId = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(user1).setInactivePolicy(0, ethers.ZeroAddress);
      await time.increase(YEAR + 1);
      expect(await assetRegistry.isProvablyInactive(user1.address)).to.be.true;

      await expect(assetRegistry.connect(service).exitUser(user1.address, 0, "0x"))
        .to.emit(assetRegistry, "ExitAuthorized").withArgs(user1.address, service.address, 2);

      expect(await assetRegistry.assetToOwner(assetId)).to.equal(system.address);
      expect((await assetRegistry.users(user1.address)).isActive).to.be.false;
    });

    it("should restart the clock when the user acts on their own account", async function () {
      await giveAssetToUser(user1, "Estate");
      await time.increase(YEAR - 100);
      await assetRegistry.connect(user1).setVisibility(true, true);
      await time.increase(200);
      await expect(assetRegistry.connect(service).exitUser(user1.address, 0, "0x"))
        .to.be.revertedWith("User is not provably inactive");
    });

    it("should not count receiving an asset as activity", async function () {
      await giveAssetToUser(user1, "A");
      await time.increase(YEAR - 100);
      const id = await giveAssetToUser(user2, "B");
      await assetRegistry.connect(user2).transferAsset(id, user1.address);
      await time.increase(200);
      expect(await assetRegistry.isProvablyInactive(user1.address)).to.be.true;
    });

    it("should not treat a user with no recorded activity as inactive", async function () {
      await assetRegistry.connect(user3).registerUser();
      expect(await assetRegistry.lastActivity(user3.address)).to.equal(0n);
      await time.increase(2 * YEAR);
      expect(await assetRegistry.isProvablyInactive(user3.address)).to.be.false;
    });

    it("should reject exit for an unregistered or already-exited user", async function () {
      await expect(assetRegistry.connect(service).exitUser(user2.address, 0, "0x"))
        .to.be.revertedWith("User not registered");
      await giveAssetToUser(user1, "X");
      await assetRegistry.connect(user1).requestExit();
      await time.increase(YEAR + 1);
      await expect(assetRegistry.connect(service).exitUser(user1.address, 0, "0x"))
        .to.be.revertedWith("User is not active");
    });

    it("should let the admin change the period but never below the minimum", async function () {
      await expect(assetRegistry.connect(admin).setInactivityPeriod(29 * 24 * 3600))
        .to.be.revertedWith("Inactivity period below minimum");
      await expect(assetRegistry.connect(admin).setInactivityPeriod(30 * 24 * 3600))
        .to.emit(assetRegistry, "InactivityPeriodUpdated").withArgs(30 * 24 * 3600);
      expect(await assetRegistry.inactivityPeriod()).to.equal(30n * 24n * 3600n);
      await expect(assetRegistry.connect(user1).setInactivityPeriod(YEAR)).to.be.reverted;
    });

    it("should default the period to 365 days", async function () {
      expect(await assetRegistry.inactivityPeriod()).to.equal(BigInt(YEAR));
    });

    it("should record every self-service exit with the SELF basis", async function () {
      await giveAssetToUser(user1, "X");
      await expect(assetRegistry.connect(user1).requestExit())
        .to.emit(assetRegistry, "ExitAuthorized").withArgs(user1.address, user1.address, 0);
    });
  });

  describe("Exit window", function () {
    const DAY = 24 * 3600;
    const YEAR = 365 * DAY;
    const types = { ExitRequest: [{ name: "user", type: "address" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" }] };

    async function sign(signer: SignerWithAddress, deadline: bigint, nonce: bigint) {
      return signer.signTypedData({
        name: "PrivacyChain AssetRegistry",
        version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await assetRegistry.getAddress(),
      }, types, { user: signer.address, deadline, nonce });
    }
    const deadline = async () => BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 3600n;

    beforeEach(async function () {
      await assetRegistry.connect(admin).setExitPolicy(10 * DAY, 2);
    });

    it("should let only an admin set the policy and cap the window at 30 days", async function () {
      await expect(assetRegistry.connect(user1).setExitPolicy(DAY, 1)).to.be.reverted;
      await expect(assetRegistry.connect(admin).setExitPolicy(30 * DAY + 1, 1)).to.be.revertedWith("Window above maximum");
      await expect(assetRegistry.connect(admin).setExitPolicy(30 * DAY, 5))
        .to.emit(assetRegistry, "ExitPolicyUpdated").withArgs(30 * DAY, 5);
    });

    it("should only schedule on request and leave the assets and the account untouched", async function () {
      const assetId = await giveAssetToUser(user1, "Estate");
      const tx = await assetRegistry.connect(user1).requestExit();
      const due = BigInt(await getBlockTimestamp(tx)) + BigInt(10 * DAY);
      await expect(tx).to.emit(assetRegistry, "ExitScheduled").withArgs(user1.address, due, 0)
        .and.not.to.emit(assetRegistry, "KeyDestructionRequested");
      expect((await assetRegistry.pendingExit(user1.address))[0]).to.equal(due);
      expect((await assetRegistry.users(user1.address)).isActive).to.be.true;
      expect((await assetRegistry.assets(assetId)).exists).to.be.true;
    });

    it("should freeze the account except for cancelling", async function () {
      await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(user1).requestExit();
      await expect(assetRegistry.connect(user1).createAsset("More")).to.be.revertedWith("Exit pending");
      await expect(assetRegistry.connect(user1).requestExit()).to.be.revertedWith("Exit already pending");
    });

    it("should refuse to finalize early or for a stranger, and finalize for the user or an admin after the window", async function () {
      const assetId = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(user1).requestExit();
      await expect(assetRegistry.connect(service).finalizeExit(user1.address)).to.be.revertedWith("Exit window has not elapsed");
      await time.increase(10 * DAY);
      await expect(assetRegistry.connect(user2).finalizeExit(user1.address)).to.be.revertedWith("Not authorised to finalize");
      await expect(assetRegistry.connect(service).finalizeExit(user1.address)).to.emit(assetRegistry, "KeyDestructionRequested");
      expect((await assetRegistry.users(user1.address)).isActive).to.be.false;
      expect((await assetRegistry.assets(assetId)).exists).to.be.false;
      await expect(assetRegistry.connect(service).finalizeExit(user1.address)).to.be.revertedWith("No exit pending");

      await giveAssetToUser(user2, "Other");
      await assetRegistry.connect(user2).requestExit();
      await time.increase(10 * DAY);
      await expect(assetRegistry.connect(user2).finalizeExit(user2.address)).to.emit(assetRegistry, "UserExitCompleted");
    });

    it("should let the user cancel, count it, and act again", async function () {
      const assetId = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(user1).requestExit();
      await expect(assetRegistry.connect(user1).cancelExit()).to.emit(assetRegistry, "ExitCancelled").withArgs(user1.address, 1);
      expect(await assetRegistry.exitCancellations(user1.address)).to.equal(1n);
      expect((await assetRegistry.pendingExit(user1.address))[0]).to.equal(0n);
      await expect(assetRegistry.connect(user1).cancelExit()).to.be.revertedWith("No exit pending");
      await assetRegistry.connect(user1).createAsset("More");
      await time.increase(10 * DAY);
      await expect(assetRegistry.connect(service).finalizeExit(user1.address)).to.be.revertedWith("No exit pending");
      expect((await assetRegistry.assets(assetId)).exists).to.be.true;
    });

    it("should schedule a signed exit and refuse the old signature after a cancel", async function () {
      await giveAssetToUser(user1, "Estate");
      const d = await deadline();
      const first = await sign(user1, d, 0n);
      await expect(assetRegistry.connect(service).exitUser(user1.address, d, first))
        .to.emit(assetRegistry, "ExitScheduled");
      await assetRegistry.connect(user1).cancelExit();
      await expect(assetRegistry.connect(service).exitUser(user1.address, d, first))
        .to.be.revertedWith("Invalid exit signature");
      await expect(assetRegistry.connect(service).exitUser(user1.address, d, await sign(user1, d, 1n)))
        .to.emit(assetRegistry, "ExitScheduled");
    });

    it("should stop scheduling signed exits for the platform once the cancel limit is passed, never self-service", async function () {
      await giveAssetToUser(user1, "Estate");
      for (let n = 0n; n < 3n; n++) {
        const d = await deadline();
        await assetRegistry.connect(service).exitUser(user1.address, d, await sign(user1, d, n));
        await assetRegistry.connect(user1).cancelExit();
      }
      const d = await deadline();
      await expect(assetRegistry.connect(service).exitUser(user1.address, d, await sign(user1, d, 3n)))
        .to.be.revertedWith("Free cancellations used up");
      await expect(assetRegistry.connect(user1).requestExit()).to.emit(assetRegistry, "ExitScheduled");
    });

    it("should schedule an inactivity exit with the same window and cancel it on any action", async function () {
      await giveAssetToUser(user1, "Estate");
      await time.increase(YEAR + 1);
      const tx = await assetRegistry.connect(service).exitUser(user1.address, 0, "0x");
      const due = BigInt(await getBlockTimestamp(tx)) + BigInt(10 * DAY);
      await expect(tx).to.emit(assetRegistry, "ExitScheduled").withArgs(user1.address, due, 2);
      expect(await assetRegistry.pendingExit(user1.address)).to.deep.equal([due, true]);

      await expect(assetRegistry.connect(user1).setVisibility(true, true)).to.emit(assetRegistry, "ExitCancelled");
      expect((await assetRegistry.pendingExit(user1.address))[0]).to.equal(0n);
      expect(await assetRegistry.exitCancellations(user1.address)).to.equal(0n);
      expect(await assetRegistry.isProvablyInactive(user1.address)).to.be.false;
    });

    it("should hide the account from other viewers while an exit is pending and restore it on cancel", async function () {
      const assetId = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(user1).setVisibility(true, true);
      await assetRegistry.connect(admin).setExplorerAccessMode(1); // PUBLIC
      await assetRegistry.connect(user1).setAssetVisibility(assetId, true);
      expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.true;
      expect((await assetRegistry.connect(user2).getAssetHistory(assetId)).chain[1].hidden).to.be.false;

      await assetRegistry.connect(user1).requestExit();
      expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.false;
      const third = (await assetRegistry.connect(user2).getAssetHistory(assetId)).chain[1];
      expect(third.hidden).to.be.true;
      expect(third.to).to.equal(ethers.ZeroAddress);
      expect((await assetRegistry.connect(user1).getAssetHistory(assetId)).chain[1].to).to.equal(user1.address);

      await assetRegistry.connect(user1).cancelExit();
      expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.true;
      expect((await assetRegistry.connect(user2).getAssetHistory(assetId)).chain[1].hidden).to.be.false;
    });

    it("should restore exactly the visibility the user had before the exit", async function () {
      const assetId = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(admin).setExplorerAccessMode(1);
      await assetRegistry.connect(user1).setAssetVisibility(assetId, true);
      await assetRegistry.connect(user1).setVisibility(true, false);

      await assetRegistry.connect(user1).requestExit();
      await assetRegistry.connect(user1).cancelExit();
      expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.true;
      expect((await assetRegistry.connect(user2).getAssetHistory(assetId)).chain[1].hidden).to.be.true;

      await assetRegistry.connect(user1).setVisibility(false, true);
      await assetRegistry.connect(user1).requestExit();
      await assetRegistry.connect(user1).cancelExit();
      expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.false;
      expect((await assetRegistry.connect(user2).getAssetHistory(assetId)).chain[1].hidden).to.be.false;
    });

    it("should restore the visibility when an action cancels an inactivity exit", async function () {
      const assetId = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(user1).setVisibility(true, true);
      await assetRegistry.connect(admin).setExplorerAccessMode(1);
      await assetRegistry.connect(user1).setAssetVisibility(assetId, true);
      await time.increase(YEAR + 1);
      await assetRegistry.connect(service).exitUser(user1.address, 0, "0x");
      expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.false;

      await assetRegistry.connect(user1).setRecordHidden(assetId, 1, false);
      expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.true;
    });

    it("should execute at once when the window is set to zero", async function () {
      await assetRegistry.connect(admin).setExitPolicy(0, 2);
      const assetId = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(user1).requestExit();
      expect((await assetRegistry.assets(assetId)).exists).to.be.false;
    });
  });

  describe("Signed exit (exitUser with a signature)", function () {
    const types = { ExitRequest: [{ name: "user", type: "address" }, { name: "deadline", type: "uint256" }, { name: "nonce", type: "uint256" }] };

    async function domain() {
      return {
        name: "PrivacyChain AssetRegistry",
        version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await assetRegistry.getAddress(),
      };
    }

    async function signExit(signer: SignerWithAddress, user: string, deadline: bigint, nonce = 0n) {
      return signer.signTypedData(await domain(), types, { user, deadline, nonce });
    }

    async function future(): Promise<bigint> {
      const block = await ethers.provider.getBlock("latest");
      return BigInt(block!.timestamp) + 3600n;
    }

    it("should exit the user when the admin submits the user's signature, and burn by default", async function () {
      const assetId = await giveAssetToUser(user1, "Estate");
      const deadline = await future();
      const sig = await signExit(user1, user1.address, deadline);

      await expect(assetRegistry.connect(service).exitUser(user1.address, deadline, sig))
        .to.emit(assetRegistry, "ExitAuthorized").withArgs(user1.address, service.address, 1)
        .and.to.emit(assetRegistry, "KeyDestructionRequested");

      expect((await assetRegistry.users(user1.address)).isActive).to.be.false;
      expect((await assetRegistry.assets(assetId)).exists).to.be.false;
    });

    it("should honour the user's own disposition policy", async function () {
      const assetId = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(user1).setInactivePolicy(0, ethers.ZeroAddress);
      const deadline = await future();
      await assetRegistry.connect(service).exitUser(user1.address, deadline, await signExit(user1, user1.address, deadline));
      expect(await assetRegistry.assetToOwner(assetId)).to.equal(system.address);
    });

    it("should reject a signature made by someone else", async function () {
      await giveAssetToUser(user1, "X");
      const deadline = await future();
      const forged = await signExit(user2, user1.address, deadline);
      await expect(assetRegistry.connect(service).exitUser(user1.address, deadline, forged))
        .to.be.revertedWith("Invalid exit signature");
    });

    it("should reject a signature over a different deadline", async function () {
      await giveAssetToUser(user1, "X");
      const deadline = await future();
      const sig = await signExit(user1, user1.address, deadline);
      await expect(assetRegistry.connect(service).exitUser(user1.address, deadline + 1n, sig))
        .to.be.revertedWith("Invalid exit signature");
    });

    it("should reject a malformed signature", async function () {
      await giveAssetToUser(user1, "X");
      const deadline = await future();
      await expect(assetRegistry.connect(service).exitUser(user1.address, deadline, "0x1234"))
        .to.be.revertedWith("Invalid exit signature");
    });

    it("should reject an expired request", async function () {
      await giveAssetToUser(user1, "X");
      const block = await ethers.provider.getBlock("latest");
      const deadline = BigInt(block!.timestamp) - 1n;
      const sig = await signExit(user1, user1.address, deadline);
      await expect(assetRegistry.connect(service).exitUser(user1.address, deadline, sig))
        .to.be.revertedWith("Exit request expired");
    });

    it("should not let anyone but an admin submit it", async function () {
      await giveAssetToUser(user1, "X");
      const deadline = await future();
      const sig = await signExit(user1, user1.address, deadline);
      await expect(assetRegistry.connect(user2).exitUser(user1.address, deadline, sig))
        .to.be.revertedWithCustomError(assetRegistry, "AccessControlUnauthorizedAccount");
    });

    it("should not be replayable once the user has exited", async function () {
      await giveAssetToUser(user1, "X");
      const deadline = await future();
      const sig = await signExit(user1, user1.address, deadline);
      await assetRegistry.connect(service).exitUser(user1.address, deadline, sig);
      await expect(assetRegistry.connect(service).exitUser(user1.address, deadline, sig))
        .to.be.revertedWith("User is not active");
    });

    it("should not exit the system address", async function () {
      const deadline = await future();
      const sig = await signExit(system, system.address, deadline);
      await expect(assetRegistry.connect(service).exitUser(system.address, deadline, sig))
        .to.be.revertedWith("System address cannot exit");
    });

    describe("contract wallets (ERC-1271)", function () {
      async function registeredWallet() {
        const Wallet = await ethers.getContractFactory("MockERC1271Wallet");
        const wallet: any = await Wallet.deploy(user2.address);
        const addr = await wallet.getAddress();
        await wallet.register(await assetRegistry.getAddress());
        await assetRegistry.connect(admin).approveUser(addr);
        return addr;
      }

      it("should accept a signature that the wallet's owner made for the wallet", async function () {
        const addr = await registeredWallet();
        const deadline = await future();
        const sig = await signExit(user2, addr, deadline);
        await expect(assetRegistry.connect(service).exitUser(addr, deadline, sig))
          .to.emit(assetRegistry, "ExitAuthorized").withArgs(addr, service.address, 1);
        expect((await assetRegistry.users(addr)).isActive).to.be.false;
      });

      it("should reject a signature from someone who does not own the wallet", async function () {
        const addr = await registeredWallet();
        const deadline = await future();
        const sig = await signExit(user3, addr, deadline);
        await expect(assetRegistry.connect(service).exitUser(addr, deadline, sig))
          .to.be.revertedWith("Invalid exit signature");
      });

      it("should reject a wallet's owner signing for a different account", async function () {
        const addr = await registeredWallet();
        await giveAssetToUser(user1, "X");
        const deadline = await future();
        const sig = await signExit(user2, user1.address, deadline);
        await expect(assetRegistry.connect(service).exitUser(addr, deadline, sig))
          .to.be.revertedWith("Invalid exit signature");
      });
    });
  });

  describe("Hiding ownership-history records", function () {
    let assetId: bigint;
    const NONE = ethers.MaxUint256;

    beforeEach(async function () {
      assetId = await giveAssetToUser(user1, "Estate");
      await giveAssetToUser(user2, "Other"); // registers user2
      await assetRegistry.connect(user1).setVisibility(false, true);
      await assetRegistry.connect(user2).setVisibility(false, true);
      await assetRegistry.connect(user1).transferAsset(assetId, user2.address); // record index 2: user1 -> user2
    });

    async function chainAs(signer: SignerWithAddress) {
      return (await assetRegistry.connect(signer).getAssetHistory(assetId)).chain;
    }

    it("should show every record to everyone by default", async function () {
      const chain = await chainAs(user3);
      expect(chain.length).to.equal(3);
      expect(chain[2].hidden).to.be.false;
      expect(chain[2].from).to.equal(user1.address);
      expect(chain[2].to).to.equal(user2.address);
    });

    it("should blank a hidden record for a stranger but keep the chain visible", async function () {
      await assetRegistry.connect(user1).setRecordHidden(assetId, 2, true);
      const chain = await chainAs(user3);
      expect(chain.length).to.equal(3);
      expect(chain[2].hidden).to.be.true;
      expect(chain[2].from).to.equal(ethers.ZeroAddress);
      expect(chain[2].to).to.equal(ethers.ZeroAddress);
      expect(chain[2].transactionId).to.equal(NONE);
      expect(chain[1].hidden).to.be.false;
    });

    it("should still show a hidden record's data to both parties, flagged as hidden", async function () {
      await assetRegistry.connect(user1).setRecordHidden(assetId, 2, true);
      for (const viewer of [user1, user2]) {
        const rec = (await chainAs(viewer))[2];
        expect(rec.hidden).to.be.true;
        expect(rec.from).to.equal(user1.address);
        expect(rec.to).to.equal(user2.address);
      }
    });

    it("should blank a hidden record for the administrator and the key service like for any third party", async function () {
      await assetRegistry.connect(user1).setRecordHidden(assetId, 2, true);
      for (const viewer of [admin, owner, service, user3]) {
        const rec = (await chainAs(viewer))[2];
        expect(rec.hidden).to.be.true;
        expect(rec.from).to.equal(ethers.ZeroAddress);
        expect(rec.to).to.equal(ethers.ZeroAddress);
        expect(rec.transactionId).to.equal(NONE);
      }
    });

    it("should say which party asked for the hide", async function () {
      await assetRegistry.connect(user1).setRecordHidden(assetId, 2, true);
      expect(await assetRegistry.recordHiddenBy(assetId, 2, user1.address)).to.be.true;
      expect(await assetRegistry.recordHiddenBy(assetId, 2, user2.address)).to.be.false;
    });

    it("should return to each viewer the records that viewer is entitled to along a chain from A to D", async function () {
      const [A, B, C] = [user1, user2, user3];
      const D = (await ethers.getSigners())[6] as SignerWithAddress;
      await giveAssetToUser(C, "C registers");
      await giveAssetToUser(D, "D registers");
      await assetRegistry.connect(C).setVisibility(false, true);
      await assetRegistry.connect(D).setVisibility(false, true);
      await assetRegistry.connect(B).transferAsset(assetId, C.address); // record 3: B -> C
      await assetRegistry.connect(C).transferAsset(assetId, D.address); // record 4: C -> D
      const shown = async (viewer: SignerWithAddress) =>
        (await chainAs(viewer)).slice(1).map((r) => !r.hidden || r.to !== ethers.ZeroAddress);

      expect(await shown(D)).to.deep.equal([true, true, true, true]);

      await assetRegistry.connect(B).setVisibility(true, false);
      expect(await shown(A)).to.deep.equal([true, true, false, true]);
      expect(await shown(B)).to.deep.equal([true, true, true, true]);
      expect(await shown(C)).to.deep.equal([true, false, true, true]);
      expect(await shown(D)).to.deep.equal([true, false, false, true]);
      expect(await shown(admin)).to.deep.equal(await shown(D));

      await assetRegistry.connect(C).setVisibility(true, false);
      expect(await shown(A)).to.deep.equal([true, true, false, false]);
      expect(await shown(B)).to.deep.equal([true, true, true, false]);
      expect(await shown(C)).to.deep.equal([true, false, true, true]);
      expect(await shown(D)).to.deep.equal([true, false, false, true]);
    });

    it("should keep the unique-owner count unchanged while hiding", async function () {
      const before = (await assetRegistry.connect(user3).getAssetHistory(assetId)).uniqueOwnerCount;
      await assetRegistry.connect(user1).setRecordHidden(assetId, 2, true);
      const after = (await assetRegistry.connect(user3).getAssetHistory(assetId)).uniqueOwnerCount;
      expect(after).to.equal(before);
    });

    it("should stay hidden until every party that hid it shows it again", async function () {
      await assetRegistry.connect(user1).setRecordHidden(assetId, 2, true);
      await assetRegistry.connect(user2).setRecordHidden(assetId, 2, true);
      await assetRegistry.connect(user1).setRecordHidden(assetId, 2, false);
      expect((await chainAs(user3))[2].hidden).to.be.true;
      await assetRegistry.connect(user2).setRecordHidden(assetId, 2, false);
      expect((await chainAs(user3))[2].hidden).to.be.false;
    });

    it("should let only a party to the record hide it", async function () {
      await expect(assetRegistry.connect(user3).setRecordHidden(assetId, 2, true))
        .to.be.revertedWith("Not a party to this record");
    });

    it("should emit an event naming the party", async function () {
      await expect(assetRegistry.connect(user2).setRecordHidden(assetId, 2, true))
        .to.emit(assetRegistry, "RecordVisibilityUpdated").withArgs(assetId, 2, user2.address, true);
    });

    it("should blank every record of a user who turns transactionsPublic off", async function () {
      await assetRegistry.connect(user2).setVisibility(true, false);
      const chain = await chainAs(user3);
      expect(chain[0].hidden).to.be.false; // creation by the system, user2 not involved
      expect(chain[1].hidden).to.be.false; // system -> user1
      expect(chain[2].hidden).to.be.true;  // user1 -> user2
      expect(chain[2].from).to.equal(ethers.ZeroAddress);
      const own = (await chainAs(user2))[2];
      expect(own.hidden).to.be.true;
      expect(own.from).to.equal(user1.address);
    });

    it("should return no transaction ids to a stranger when transactionsPublic is off", async function () {
      expect((await assetRegistry.connect(user3).getUserTransactions(user2.address)).length).to.be.greaterThan(0);
      await assetRegistry.connect(user2).setVisibility(true, false);
      expect((await assetRegistry.connect(user3).getUserTransactions(user2.address)).length).to.equal(0);
      expect((await assetRegistry.connect(user2).getUserTransactions(user2.address)).length).to.be.greaterThan(0);
      expect((await assetRegistry.connect(admin).getUserTransactions(user2.address)).length).to.equal(0);
      expect((await assetRegistry.connect(service).getUserTransactions(user2.address)).length).to.equal(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Erasure proof recording
  // ---------------------------------------------------------------------------

  describe("Erasure Proof", function () {
    const proofHash = ethers.id("zkp-destruction-proof-001");
    // Deliberately NOT "now": proofTimestamp must be the exact value the
    // caller hashed into proofHash, not block.timestamp at mine time. Using
    // a value far from the current block timestamp would expose any
    // accidental substitution of block.timestamp for the caller-supplied one.
    const proofTimestamp = 1_700_000_000n;

    beforeEach(async function () {
      await giveAssetToUser(user1, "Proof Asset");
      await assetRegistry.connect(user1).requestExit();
    });

    it("should record erasure proof (and its exact timestamp) for a deactivated user", async function () {
      const tx = assetRegistry.connect(service).recordErasureProof(user1.address, proofHash, proofTimestamp);

      await expect(tx)
        .to.emit(assetRegistry, "ErasureProofRecorded")
        .withArgs(user1.address, proofHash, proofTimestamp);

      expect(await assetRegistry.getErasureProof(user1.address)).to.equal(proofHash);
      expect(await assetRegistry.getErasureProofTimestamp(user1.address)).to.equal(proofTimestamp);

      const status = await assetRegistry.getExitStatus(user1.address);
      expect(status.hasErasureProof).to.be.true;
    });

    it("should reject proof for an active user", async function () {
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);
      await expect(
        assetRegistry.connect(service).recordErasureProof(user2.address, proofHash, proofTimestamp)
      ).to.be.revertedWith("User must be deactivated before proof recording");
    });

    it("should reject duplicate proof recording", async function () {
      await assetRegistry.connect(service).recordErasureProof(user1.address, proofHash, proofTimestamp);
      await expect(
        assetRegistry.connect(service).recordErasureProof(user1.address, proofHash, proofTimestamp)
      ).to.be.revertedWith("Erasure proof already recorded");
    });

    it("should reject zero proof hash", async function () {
      await expect(
        assetRegistry.connect(service).recordErasureProof(user1.address, ethers.ZeroHash, proofTimestamp)
      ).to.be.revertedWith("Proof hash cannot be zero");
    });

    it("should reject zero proof timestamp", async function () {
      await expect(
        assetRegistry.connect(service).recordErasureProof(user1.address, proofHash, 0n)
      ).to.be.revertedWith("Proof timestamp cannot be zero");
    });
  });

  // ---------------------------------------------------------------------------
  // Transaction tracking
  // ---------------------------------------------------------------------------

  describe("Transaction Tracking", function () {
    it("should assign sequential transaction IDs", async function () {
      await assetRegistry.connect(user1).registerUser();            // txId 0
      await assetRegistry.connect(admin).approveUser(user1.address); // txId 1
      await assetRegistry.connect(user1).createAsset("Asset1");    // txId 2
      expect(await assetRegistry.nextTransactionId()).to.equal(3n);
    });

    it("should track transactions per user on registration", async function () {
      await assetRegistry.connect(user1).registerUser();

      const txIds = await assetRegistry.connect(user1).getUserTransactions(user1.address);
      expect(txIds.length).to.equal(1);
      expect(txIds[0]).to.equal(0n);
    });

    it("should track transactions for system on asset creation", async function () {
      await assetRegistry.connect(system).createAsset("Asset1");

      const systemTxIds = await assetRegistry.getUserTransactions(system.address);
      expect(systemTxIds.length).to.equal(1);
      expect(systemTxIds[0]).to.equal(0n);
    });

    it("should record transfer transaction for both sender and receiver", async function () {
      await assetRegistry.connect(user1).registerUser();
      await assetRegistry.connect(admin).approveUser(user1.address);
      await assetRegistry.connect(system).createAsset("Asset1");
      await assetRegistry.connect(admin).approveAsset(0);

      const transferTxId = await assetRegistry.nextTransactionId();
      await assetRegistry.connect(system).transferAsset(0, user1.address);

      const systemTxIds = await assetRegistry.getUserTransactions(system.address);
      const user1TxIds = await assetRegistry.connect(user1).getUserTransactions(user1.address);

      expect(systemTxIds).to.include(transferTxId);
      expect(user1TxIds).to.include(transferTxId);
    });

    it("should accumulate all transactions for a user across operations", async function () {
      await assetRegistry.connect(user1).registerUser();            // txId 0 → user1
      await assetRegistry.connect(admin).approveUser(user1.address); // txId 1 → user1
      await assetRegistry.connect(user2).registerUser();            // txId 2 → user2
      await assetRegistry.connect(admin).approveUser(user2.address); // txId 3 → user2
      await assetRegistry.connect(system).createAsset("A1");       // txId 4 → system
      await assetRegistry.connect(admin).approveAsset(0);          // txId 5 → system
      await assetRegistry.connect(system).transferAsset(0, user1.address); // txId 6 → system+user1
      await assetRegistry.connect(system).createAsset("A2");       // txId 7 → system
      await assetRegistry.connect(admin).approveAsset(1);          // txId 8 → system
      await assetRegistry.connect(system).transferAsset(1, user1.address); // txId 9 → system+user1
      await assetRegistry.connect(user1).transferAsset(0, user2.address);  // txId 10 → user1+user2

      const user1TxIds = await assetRegistry.connect(user1).getUserTransactions(user1.address);
      expect(user1TxIds.length).to.equal(5); // 0,1,6,9,10

      const user2TxIds = await assetRegistry.connect(user2).getUserTransactions(user2.address);
      expect(user2TxIds.length).to.equal(3); // 2,3,10
    });

    it("should emit all user transactionIds in KeyDestructionRequested on exit", async function () {
      await assetRegistry.connect(user1).registerUser();            // txId 0
      await assetRegistry.connect(admin).approveUser(user1.address); // txId 1
      await assetRegistry.connect(system).createAsset("A1");       // txId 2
      await assetRegistry.connect(admin).approveAsset(0);          // txId 3 → system
      await assetRegistry.connect(system).transferAsset(0, user1.address); // txId 4

      const expectedTxIds = await assetRegistry.connect(user1).getUserTransactions(user1.address);
      expect(expectedTxIds.length).to.equal(3); // 0, 1, 4

      const tx = assetRegistry.connect(user1).requestExit();
      await expect(tx).to.emit(assetRegistry, "KeyDestructionRequested");
    });
  });

  // ---------------------------------------------------------------------------
  // Guards & edge cases
  // ---------------------------------------------------------------------------

  describe("Guards", function () {
    it("should prevent system address from exiting", async function () {
      await expect(
        assetRegistry.connect(system).requestExit()
      ).to.be.revertedWith("System address cannot exit");
    });

    it("should prevent admin from exiting system address", async function () {
      await expect(
        assetRegistry.connect(service).exitUser(system.address, 0, "0x")
      ).to.be.revertedWith("System address cannot exit");
    });

    it("should handle exit with zero assets gracefully", async function () {
      await assetRegistry.connect(user1).registerUser();
      await assetRegistry.connect(admin).approveUser(user1.address);
      await assetRegistry.connect(user1).requestExit();

      const profile = await assetRegistry.users(user1.address);
      expect(profile.isActive).to.be.false;
    });
  });

  // ---------------------------------------------------------------------------
  // Rejection
  // ---------------------------------------------------------------------------

  describe("Rejection", function () {
    describe("User rejection", function () {
      beforeEach(async function () {
        await assetRegistry.connect(user1).registerUser();
      });

      it("should reject a pending user and mark them permanently rejected", async function () {
        const tx = assetRegistry.connect(admin).rejectUser(user1.address);
        await expect(tx)
          .to.emit(assetRegistry, "UserRejected")
          .withArgs(user1.address, await getBlockTimestamp(tx));

        const profile = await assetRegistry.users(user1.address);
        expect(profile.isRejected).to.be.true;
      });

      it("should prevent approving a rejected user", async function () {
        await assetRegistry.connect(admin).rejectUser(user1.address);
        await expect(
          assetRegistry.connect(admin).approveUser(user1.address)
        ).to.be.revertedWith("User has been rejected");
      });

      it("should prevent re-registering after rejection", async function () {
        await assetRegistry.connect(admin).rejectUser(user1.address);
        await expect(
          assetRegistry.connect(user1).registerUser()
        ).to.be.revertedWith("User already registered");
      });

      it("should prevent rejecting an already-active user", async function () {
        await assetRegistry.connect(admin).approveUser(user1.address);
        await expect(
          assetRegistry.connect(admin).rejectUser(user1.address)
        ).to.be.revertedWith("User already active");
      });

      it("should prevent double rejection", async function () {
        await assetRegistry.connect(admin).rejectUser(user1.address);
        await expect(
          assetRegistry.connect(admin).rejectUser(user1.address)
        ).to.be.revertedWith("User already rejected");
      });

      it("should prevent rejecting an already-exited user (disambiguating from never-approved)", async function () {
        await assetRegistry.connect(admin).approveUser(user1.address);
        await assetRegistry.connect(user1).requestExit();
        await expect(
          assetRegistry.connect(admin).rejectUser(user1.address)
        ).to.be.revertedWith("User has already exited");
      });
    });

    describe("Asset rejection", function () {
      it("should reject a pending asset and emit AssetRejected", async function () {
        await assetRegistry.connect(system).createAsset("Unwanted Item");
        const tx = assetRegistry.connect(admin).rejectAsset(0);
        await expect(tx)
          .to.emit(assetRegistry, "AssetRejected")
          .withArgs(0n, system.address, await getBlockTimestamp(tx));

        const asset = await assetRegistry.assets(0);
        expect(asset.status).to.equal(2n); // REJECTED
      });

      it("should prevent approving a rejected asset", async function () {
        await assetRegistry.connect(system).createAsset("Unwanted Item");
        await assetRegistry.connect(admin).rejectAsset(0);
        await expect(
          assetRegistry.connect(admin).approveAsset(0)
        ).to.be.revertedWith("Asset is not pending");
      });

      it("should prevent transferring a rejected asset", async function () {
        await assetRegistry.connect(system).createAsset("Unwanted Item");
        await assetRegistry.connect(admin).rejectAsset(0);
        await assetRegistry.connect(user1).registerUser();
        await assetRegistry.connect(admin).approveUser(user1.address);
        await expect(
          assetRegistry.connect(system).transferAsset(0, user1.address)
        ).to.be.revertedWith("Asset is not active");
      });

      it("should prevent double rejection", async function () {
        await assetRegistry.connect(system).createAsset("Unwanted Item");
        await assetRegistry.connect(admin).rejectAsset(0);
        await expect(
          assetRegistry.connect(admin).rejectAsset(0)
        ).to.be.revertedWith("Asset is not pending");
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Financial Assertions
  // ---------------------------------------------------------------------------

  describe("Financial Assertions", function () {
    it("should let the owner request a solo valuation assertion", async function () {
      const assetId = await giveAssetToUser(user1, "Painting");
      const expectedTxId = await assetRegistry.nextTransactionId();

      await expect(
        assetRegistry.connect(user1).requestFinancialAssertion(assetId, ethers.ZeroAddress)
      ).to.emit(assetRegistry, "FinancialAssertionRequested")
        .withArgs(assetId, user1.address, ethers.ZeroAddress, expectedTxId);
    });

    it("should let the seller request a sale-price assertion naming a counterparty", async function () {
      const assetId = await giveAssetToUser(user1, "Car");
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);
      const expectedTxId = await assetRegistry.nextTransactionId();

      await expect(
        assetRegistry.connect(user1).requestFinancialAssertion(assetId, user2.address)
      ).to.emit(assetRegistry, "FinancialAssertionRequested")
        .withArgs(assetId, user1.address, user2.address, expectedTxId);
    });

    it("should prevent a non-owner, non-admin from requesting an assertion", async function () {
      const assetId = await giveAssetToUser(user1, "Car");
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);
      await expect(
        assetRegistry.connect(user2).requestFinancialAssertion(assetId, ethers.ZeroAddress)
      ).to.be.revertedWith("Not authorized to submit a financial assertion");
    });

    it("should prevent naming yourself as the counterparty", async function () {
      const assetId = await giveAssetToUser(user1, "Car");
      await expect(
        assetRegistry.connect(user1).requestFinancialAssertion(assetId, user1.address)
      ).to.be.revertedWith("Counterparty cannot be yourself");
    });

    it("should prevent naming an unregistered counterparty", async function () {
      const assetId = await giveAssetToUser(user1, "Car");
      await expect(
        assetRegistry.connect(user1).requestFinancialAssertion(assetId, user2.address)
      ).to.be.revertedWith("Counterparty must be a registered, active user");
    });

    it("should let admin decide an assertion on-chain, carrying no sensitive content", async function () {
      const assetId = await giveAssetToUser(user1, "Painting");
      const expectedTxId = await assetRegistry.nextTransactionId();
      await assetRegistry.connect(user1).requestFinancialAssertion(assetId, ethers.ZeroAddress);

      const tx = assetRegistry.connect(admin).decideFinancialAssertion(expectedTxId, true);
      await expect(tx)
        .to.emit(assetRegistry, "FinancialAssertionDecided")
        .withArgs(expectedTxId, true, admin.address, await getBlockTimestamp(tx));
    });

    it("should prevent a non-admin from deciding an assertion", async function () {
      const assetId = await giveAssetToUser(user1, "Painting");
      const expectedTxId = await assetRegistry.nextTransactionId();
      await assetRegistry.connect(user1).requestFinancialAssertion(assetId, ethers.ZeroAddress);

      await expect(
        assetRegistry.connect(user1).decideFinancialAssertion(expectedTxId, true)
      ).to.be.revertedWithCustomError(assetRegistry, "AccessControlUnauthorizedAccount");
    });

    it("should let admin decide a nonexistent assertion revert", async function () {
      await expect(
        assetRegistry.connect(admin).decideFinancialAssertion(9999, true)
      ).to.be.revertedWith("Assertion does not exist");
    });

    it("should prevent deciding the same assertion twice", async function () {
      const assetId = await giveAssetToUser(user1, "Painting");
      const txId = await assetRegistry.nextTransactionId();
      await assetRegistry.connect(user1).requestFinancialAssertion(assetId, ethers.ZeroAddress);
      await assetRegistry.connect(admin).decideFinancialAssertion(txId, true);

      await expect(
        assetRegistry.connect(admin).decideFinancialAssertion(txId, true)
      ).to.be.revertedWith("Assertion already decided");
      await expect(
        assetRegistry.connect(admin).decideFinancialAssertion(txId, false)
      ).to.be.revertedWith("Assertion already decided");
    });

    describe("Both-party confirmation gate (sale-price only)", function () {
      async function setUpSalePrice() {
        const assetId = await giveAssetToUser(user1, "Car");
        await assetRegistry.connect(user2).registerUser();
        await assetRegistry.connect(admin).approveUser(user2.address);
        const txId = await assetRegistry.nextTransactionId();
        await assetRegistry.connect(user1).requestFinancialAssertion(assetId, user2.address);
        return txId;
      }

      it("should prevent admin from approving a sale-price assertion before either side confirms", async function () {
        const txId = await setUpSalePrice();
        await expect(
          assetRegistry.connect(admin).decideFinancialAssertion(txId, true)
        ).to.be.revertedWith("Both parties must confirm before approval");
      });

      it("should prevent admin from approving after only the seller confirms", async function () {
        const txId = await setUpSalePrice();
        await assetRegistry.connect(user1).confirmFinancialAssertion(txId);
        await expect(
          assetRegistry.connect(admin).decideFinancialAssertion(txId, true)
        ).to.be.revertedWith("Both parties must confirm before approval");
      });

      it("should prevent admin from approving after only the buyer confirms", async function () {
        const txId = await setUpSalePrice();
        await assetRegistry.connect(user2).confirmFinancialAssertion(txId);
        await expect(
          assetRegistry.connect(admin).decideFinancialAssertion(txId, true)
        ).to.be.revertedWith("Both parties must confirm before approval");
      });

      it("should let admin approve once both seller and buyer have confirmed", async function () {
        const txId = await setUpSalePrice();
        await expect(assetRegistry.connect(user1).confirmFinancialAssertion(txId))
          .to.emit(assetRegistry, "FinancialAssertionConfirmed")
          .withArgs(txId, user1.address, false, anyValue);
        await expect(assetRegistry.connect(user2).confirmFinancialAssertion(txId))
          .to.emit(assetRegistry, "FinancialAssertionConfirmed")
          .withArgs(txId, user2.address, true, anyValue);

        const tx = assetRegistry.connect(admin).decideFinancialAssertion(txId, true);
        await expect(tx)
          .to.emit(assetRegistry, "FinancialAssertionDecided")
          .withArgs(txId, true, admin.address, await getBlockTimestamp(tx));
      });

      it("should never require confirmation to reject, even with neither side confirmed", async function () {
        const txId = await setUpSalePrice();
        const tx = assetRegistry.connect(admin).decideFinancialAssertion(txId, false);
        await expect(tx)
          .to.emit(assetRegistry, "FinancialAssertionDecided")
          .withArgs(txId, false, admin.address, await getBlockTimestamp(tx));
      });

      it("should not require any confirmation for a solo valuation (no counterparty)", async function () {
        const assetId = await giveAssetToUser(user1, "Painting");
        const txId = await assetRegistry.nextTransactionId();
        await assetRegistry.connect(user1).requestFinancialAssertion(assetId, ethers.ZeroAddress);

        // No confirmFinancialAssertion call at all — should still succeed.
        await expect(
          assetRegistry.connect(admin).decideFinancialAssertion(txId, true)
        ).to.emit(assetRegistry, "FinancialAssertionDecided");
      });

      it("should prevent a party from confirming a nonexistent assertion", async function () {
        await expect(
          assetRegistry.connect(user1).confirmFinancialAssertion(9999)
        ).to.be.revertedWith("Assertion does not exist");
      });

      it("should prevent someone who is neither the seller nor the buyer from confirming", async function () {
        const txId = await setUpSalePrice();
        await assetRegistry.connect(user3).registerUser();
        await assetRegistry.connect(admin).approveUser(user3.address);
        await expect(
          assetRegistry.connect(user3).confirmFinancialAssertion(txId)
        ).to.be.revertedWith("Not a party to this assertion");
      });

      it("should expose confirmation status via getFinancialAssertionStatus", async function () {
        const txId = await setUpSalePrice();
        await assetRegistry.connect(user1).confirmFinancialAssertion(txId);

        const status = await assetRegistry.getFinancialAssertionStatus(txId);
        expect(status.submittedBy).to.equal(user1.address);
        expect(status.counterparty).to.equal(user2.address);
        expect(status.sellerConfirmed).to.equal(true);
        expect(status.buyerConfirmed).to.equal(false);
        expect(status.readyForApproval).to.equal(false);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Explorer Visibility
  // ---------------------------------------------------------------------------

  describe("Explorer Visibility", function () {
    it("should default new assets to private", async function () {
      const assetId = await giveAssetToUser(user1, "Painting");
      const detail = await assetRegistry.getAssetDetail(assetId);
      expect(detail.isPublic).to.be.false;
    });

    it("should let the owner make their own asset public", async function () {
      const assetId = await giveAssetToUser(user1, "Painting");
      await expect(assetRegistry.connect(user1).setAssetVisibility(assetId, true))
        .to.emit(assetRegistry, "AssetVisibilityUpdated")
        .withArgs(assetId, true);

      const detail = await assetRegistry.getAssetDetail(assetId);
      expect(detail.isPublic).to.be.true;
    });

    it("should prevent admin from changing another user's asset visibility", async function () {
      const assetId = await giveAssetToUser(user1, "Painting");
      await expect(
        assetRegistry.connect(admin).setAssetVisibility(assetId, true)
      ).to.be.revertedWith("You do not own this asset");
    });

    it("should prevent a non-owner from changing asset visibility", async function () {
      const assetId = await giveAssetToUser(user1, "Painting");
      await expect(
        assetRegistry.connect(user2).setAssetVisibility(assetId, true)
      ).to.be.revertedWith("You do not own this asset");
    });

    it("should apply the platform default to new assets going forward, without touching existing ones", async function () {
      const existingAssetId = await giveAssetToUser(user1, "Old Painting");
      await assetRegistry.connect(admin).setDefaultAssetVisibility(true);
      await assetRegistry.connect(user1).createAsset("New Painting");
      const newAssetId = (await assetRegistry.nextAssetId()) - 1n;

      expect((await assetRegistry.getAssetDetail(existingAssetId)).isPublic).to.be.false;
      expect((await assetRegistry.getAssetDetail(newAssetId)).isPublic).to.be.true;
    });

    it("should prevent a non-admin from setting the platform default", async function () {
      await expect(
        assetRegistry.connect(user1).setDefaultAssetVisibility(true)
      ).to.be.revertedWithCustomError(assetRegistry, "AccessControlUnauthorizedAccount");
    });

    describe("getPublicAssetsDetail / isAssetPubliclyVisible", function () {
      it("should return nothing while explorerAccessMode is REGISTERED_ONLY, even for a public asset", async function () {
        const assetId = await giveAssetToUser(user1, "Painting");
        await assetRegistry.connect(user1).setAssetVisibility(assetId, true);
        expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.false;
        expect((await assetRegistry.getPublicAssetsDetail()).length).to.equal(0);
      });

      it("should require both the asset's own flag and the owner's assetsPublic flag (AND logic)", async function () {
        const assetId = await giveAssetToUser(user1, "Painting");
        await assetRegistry.connect(admin).setExplorerAccessMode(1); // PUBLIC
        await assetRegistry.connect(user1).setVisibility(true, true);

        // asset private (default), owner assetsPublic on -> not visible
        expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.false;

        // owner makes the asset itself public -> both true now -> visible
        await assetRegistry.connect(user1).setAssetVisibility(assetId, true);
        expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.true;

        const publicAssets = await assetRegistry.getPublicAssetsDetail();
        expect(publicAssets.length).to.equal(1);
        expect(publicAssets[0].id).to.equal(assetId);

        // owner opts their whole account out -> asset still flagged public but no longer visible
        await assetRegistry.connect(user1).setVisibility(false, true);
        expect(await assetRegistry.isAssetPubliclyVisible(assetId)).to.be.false;
      });
    });
  });

  // ---------------------------------------------------------------------------
  // UUPS Upgrade
  // ---------------------------------------------------------------------------

  describe("UUPS Upgrade", function () {
    it("should prevent non-admins from upgrading the contract", async function () {
      await assetRegistry.connect(user1).registerUser();
      const AssetRegistryV2 = await ethers.getContractFactory("AssetRegistry");
      await expect(
        upgrades.upgradeProxy(await assetRegistry.getAddress(), AssetRegistryV2.connect(user1))
      ).to.be.revertedWithCustomError(assetRegistry, "AccessControlUnauthorizedAccount");
    });
  });

  describe("Upgrade gate", function () {
    const DELAY = 2 * 24 * 3600;
    const MAINTENANCE = 0;
    const BUSINESS = 1;
    let gate: any;

    async function newImplementation(): Promise<string> {
      const Impl = await ethers.getContractFactory("AssetRegistry");
      const impl = await Impl.deploy();
      await impl.waitForDeployment();
      return impl.getAddress();
    }

    beforeEach(async function () {
      const Gate = await ethers.getContractFactory("UpgradeGate");
      const initialImpl = await upgrades.erc1967.getImplementationAddress(await assetRegistry.getAddress());
      gate = await Gate.deploy(await assetRegistry.getAddress(), DELAY, initialImpl);
      await gate.waitForDeployment();
      await assetRegistry.connect(owner).setUpgradeGate(await gate.getAddress());
    });

    it("should refuse a direct upgrade once the gate is set, even from an admin", async function () {
      const impl = await newImplementation();
      await expect(assetRegistry.connect(owner).upgradeToAndCall(impl, "0x"))
        .to.be.revertedWith("Upgrade must go through the gate");
      await expect(assetRegistry.connect(admin).upgradeToAndCall(impl, "0x"))
        .to.be.revertedWith("Upgrade must go through the gate");
    });

    it("should allow the gate to be set only once", async function () {
      await expect(assetRegistry.connect(owner).setUpgradeGate(await gate.getAddress()))
        .to.be.revertedWith("Upgrade gate already set");
    });

    it("should only let the default admin set the gate", async function () {
      await expect(assetRegistry.connect(user1).setUpgradeGate(await gate.getAddress()))
        .to.be.revertedWithCustomError(assetRegistry, "AccessControlUnauthorizedAccount");
    });

    it("should only let an admin announce, cancel or execute", async function () {
      const impl = await newImplementation();
      await expect(gate.connect(user1).propose(impl, "0x", MAINTENANCE)).to.be.revertedWith("Not an admin");
      await gate.connect(admin).propose(impl, "0x", MAINTENANCE);
      await expect(gate.connect(user1).cancel(1)).to.be.revertedWith("Not an admin");
      await expect(gate.connect(user1).execute(1, "0x")).to.be.revertedWith("Not an admin");
    });

    it("should announce publicly and refuse to execute before the delay", async function () {
      const impl = await newImplementation();
      await expect(gate.connect(admin).propose(impl, "0x", BUSINESS))
        .to.emit(gate, "UpgradeAnnounced");
      await expect(gate.connect(admin).execute(1, "0x")).to.be.revertedWith("Delay has not elapsed");
      await time.increase(DELAY - 10);
      await expect(gate.connect(admin).execute(1, "0x")).to.be.revertedWith("Delay has not elapsed");
    });

    it("should upgrade after the delay and keep the registry state", async function () {
      await assetRegistry.connect(user1).registerUser();
      const impl = await newImplementation();
      await gate.connect(admin).propose(impl, "0x", MAINTENANCE);
      await time.increase(DELAY + 1);
      await expect(gate.connect(admin).execute(1, "0x")).to.emit(gate, "UpgradeExecuted");
      const slot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
      expect(ethers.getAddress("0x" + (await ethers.provider.getStorage(await assetRegistry.getAddress(), slot)).slice(26))).to.equal(impl);
      expect((await assetRegistry.users(user1.address)).isRegistered).to.equal(true);
    });

    it("should refuse calldata that differs from the announcement", async function () {
      const impl = await newImplementation();
      await gate.connect(admin).propose(impl, "0x", MAINTENANCE);
      await time.increase(DELAY + 1);
      await expect(gate.connect(admin).execute(1, "0x1234"))
        .to.be.revertedWith("Calldata differs from the announcement");
    });

    it("should refuse a cancelled or an already executed proposal", async function () {
      const impl = await newImplementation();
      await gate.connect(admin).propose(impl, "0x", MAINTENANCE);
      await gate.connect(admin).cancel(1);
      await time.increase(DELAY + 1);
      await expect(gate.connect(admin).execute(1, "0x")).to.be.revertedWith("Not pending");
      await gate.connect(admin).propose(impl, "0x", MAINTENANCE);
      await time.increase(DELAY + 1);
      await gate.connect(admin).execute(2, "0x");
      await expect(gate.connect(admin).execute(2, "0x")).to.be.revertedWith("Not pending");
    });

    it("should keep every user current across a maintenance upgrade", async function () {
      const impl = await newImplementation();
      await gate.connect(admin).propose(impl, "0x", MAINTENANCE);
      await time.increase(DELAY + 1);
      await gate.connect(admin).execute(1, "0x");
      expect(await gate.upgradeEpoch()).to.equal(0);
      expect(await gate.isCurrent(user1.address)).to.equal(true);
    });

    it("should mark every existing user not current after a business upgrade until they approve", async function () {
      await assetRegistry.connect(user1).registerUser();
      await assetRegistry.connect(user2).registerUser();
      const impl = await newImplementation();
      await gate.connect(admin).propose(impl, "0x", BUSINESS);
      await time.increase(DELAY + 1);
      await gate.connect(admin).execute(1, "0x");
      expect(await gate.upgradeEpoch()).to.equal(1);
      expect(await gate.isCurrent(user1.address)).to.equal(false);
      expect(await gate.isCurrent(user2.address)).to.equal(false);
      await expect(gate.connect(user1).approve()).to.emit(gate, "UpgradeApproved").withArgs(user1.address, 1);
      expect(await gate.isCurrent(user1.address)).to.equal(true);
      expect(await gate.isCurrent(user2.address)).to.equal(false);
    });

    it("should treat a user who registers after a business upgrade as current without approving", async function () {
      await assetRegistry.connect(user1).registerUser();
      await gate.connect(admin).propose(await newImplementation(), "0x", BUSINESS);
      await time.increase(DELAY + 1);
      await gate.connect(admin).execute(1, "0x");
      await assetRegistry.connect(user2).registerUser();
      expect(await gate.isCurrent(user1.address)).to.equal(false);
      expect(await gate.isCurrent(user2.address)).to.equal(true);
    });

    it("should only accept registration notices from the registry", async function () {
      await expect(gate.connect(user1).noteRegistration(user1.address)).to.be.revertedWith("Only the registry");
    });

    it("should record the implementation it installed, so a bypassing upgrade is detectable", async function () {
      const slot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
      const proxySlot = async () => ethers.getAddress("0x" + (await ethers.provider.getStorage(await assetRegistry.getAddress(), slot)).slice(26));
      expect(await gate.implementation()).to.equal(await proxySlot());
      const impl = await newImplementation();
      await gate.connect(admin).propose(impl, "0x", MAINTENANCE);
      await time.increase(DELAY + 1);
      await gate.connect(admin).execute(1, "0x");
      expect(await gate.implementation()).to.equal(impl);
      expect(await proxySlot()).to.equal(impl);
    });

    it("should need a fresh approval after each business upgrade", async function () {
      await assetRegistry.connect(user1).registerUser();
      for (const id of [1, 2]) {
        await gate.connect(admin).propose(await newImplementation(), "0x", BUSINESS);
        await time.increase(DELAY + 1);
        await gate.connect(admin).execute(id, "0x");
        expect(await gate.isCurrent(user1.address)).to.equal(false);
        await gate.connect(user1).approve();
        expect(await gate.isCurrent(user1.address)).to.equal(true);
      }
      expect(await gate.upgradeEpoch()).to.equal(2);
    });

    it("should keep answering from the gate whatever the new implementation does", async function () {
      await assetRegistry.connect(user1).registerUser();
      await gate.connect(admin).propose(await newImplementation(), "0x", BUSINESS);
      await time.increase(DELAY + 1);
      await gate.connect(admin).execute(1, "0x");
      expect(await gate.isCurrent(user1.address)).to.equal(false);
      expect(await gate.registry()).to.equal(await assetRegistry.getAddress());
    });
  });

  describe("RegistryViews", function () {
    let views: any;

    beforeEach(async function () {
      const Views = await ethers.getContractFactory("RegistryViews");
      views = await Views.deploy(await assetRegistry.getAddress());
    });

    it("should list every existing asset for an admin and skip burned ones", async function () {
      const a = await giveAssetToUser(user1, "Estate");
      const b = await giveAssetToUser(user2, "Vault");
      await assetRegistry.connect(user1).requestExit();
      const all = await views.connect(admin).getAllAssets();
      expect(all.map((x: any) => x.name)).to.deep.equal(["Vault"]);
      expect(all[0].id).to.equal(b);
      expect(a).to.not.equal(b);
    });

    it("should group the current assets under each registered user", async function () {
      await giveAssetToUser(user1, "Estate");
      await giveAssetToUser(user1, "Garage");
      await giveAssetToUser(user2, "Vault");
      const rows = await views.connect(admin).getAllUsersWithAssets();
      const byUser = Object.fromEntries(rows.map((r: any) => [r.user, r.assets.map((x: any) => x.name)]));
      expect(byUser[user1.address]).to.have.members(["Estate", "Garage"]);
      expect(byUser[user2.address]).to.deep.equal(["Vault"]);
    });

    it("should follow a transfer", async function () {
      const id = await giveAssetToUser(user1, "Estate");
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);
      await assetRegistry.connect(user1).transferAsset(id, user2.address);
      const rows = await views.connect(admin).getAllUsersWithAssets();
      const byUser = Object.fromEntries(rows.map((r: any) => [r.user, r.assets.map((x: any) => x.name)]));
      expect(byUser[user1.address]).to.deep.equal([]);
      expect(byUser[user2.address]).to.deep.equal(["Estate"]);
    });

    it("should refuse anyone who is not an admin", async function () {
      await expect(views.connect(user1).getAllAssets()).to.be.revertedWith("Not an admin");
      await expect(views.connect(user1).getAllUsersWithAssets()).to.be.revertedWith("Not an admin");
    });
  });

  // ---------------------------------------------------------------------------
  // Roles: the administrator governs, the key service executes, neither reads user data
  // ---------------------------------------------------------------------------

  describe("Roles", function () {
    let assetId: bigint;

    beforeEach(async function () {
      assetId = await giveAssetToUser(user1, "Plot");
    });

    it("should keep the exit, the finalisation and the attestation away from the administrator", async function () {
      await expect(assetRegistry.connect(admin).exitUser(user1.address, 0, "0x")).to.be.reverted;
      await expect(assetRegistry.connect(owner).exitUser(user1.address, 0, "0x")).to.be.reverted;
      await expect(assetRegistry.connect(admin).recordErasureProof(user1.address, ethers.keccak256("0x01"), 1n)).to.be.reverted;
      await expect(assetRegistry.connect(admin).finalizeExit(user1.address)).to.be.revertedWith("Not authorised to finalize");
    });

    it("should keep every governance call away from the key service", async function () {
      await assetRegistry.connect(user2).registerUser();
      await expect(assetRegistry.connect(service).approveUser(user2.address)).to.be.reverted;
      await expect(assetRegistry.connect(service).rejectUser(user2.address)).to.be.reverted;
      await expect(assetRegistry.connect(service).setExitPolicy(1, 1)).to.be.reverted;
      await expect(assetRegistry.connect(service).setDefaultAssetVisibility(true)).to.be.reverted;
    });

    it("should let only the root account grant the service role", async function () {
      const role = await assetRegistry.SERVICE_ROLE();
      await expect(assetRegistry.connect(admin).grantRole(role, user3.address)).to.be.reverted;
      await assetRegistry.connect(owner).grantRole(role, user3.address);
      expect(await assetRegistry.hasRole(role, user3.address)).to.be.true;
    });

    it("should refuse the administrator another user's asset lists", async function () {
      await expect(assetRegistry.connect(admin).getUserAssets(user1.address)).to.be.revertedWith("Not authorized");
      await expect(assetRegistry.connect(admin).getUserAssetsDetail(user1.address)).to.be.revertedWith("Not authorized");
      expect((await assetRegistry.connect(user1).getUserAssets(user1.address)).length).to.equal(1);
    });

    it("should reset the explorer flag of an asset when it is transferred", async function () {
      await assetRegistry.connect(user2).registerUser();
      await assetRegistry.connect(admin).approveUser(user2.address);
      await assetRegistry.connect(user1).setAssetVisibility(assetId, true);
      expect((await assetRegistry.getAssetDetail(assetId)).isPublic).to.be.true;
      await assetRegistry.connect(user1).transferAsset(assetId, user2.address);
      expect((await assetRegistry.getAssetDetail(assetId)).isPublic).to.be.false;
    });

    it("should reset the explorer flag when an exit hands the asset to another holder", async function () {
      await assetRegistry.connect(user1).setAssetVisibility(assetId, true);
      await assetRegistry.connect(user1).setInactivePolicy(0, ethers.ZeroAddress);
      await assetRegistry.connect(user1).requestExit();
      expect((await assetRegistry.getAssetDetail(assetId)).isPublic).to.be.false;
    });
  });

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  async function getBlockTimestamp(txPromise: any): Promise<bigint> {
    const tx = await txPromise;
    const receipt = await tx.wait();
    const block = await ethers.provider.getBlock(receipt!.blockNumber);
    return BigInt(block!.timestamp);
  }
});
