// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title Eternal Garden
/// @notice Stores only encrypted-content commitments and irreversible flower states.
/// @dev One owner may plant multiple flowers under a single shared heartbeat.
contract EternalGarden {
    enum FlowerState {
        NONE,
        GROWING,
        ETERNAL
    }

    struct Garden {
        uint64 lastHeartbeat;
        uint64 plantedAt;
        uint32 heartbeatCount;
        uint32 flowerCount;
    }

    struct Flower {
        bytes32 cipherHash;
        bytes32 publicMetaHash;
        uint64 plantedAt;
        uint64 sealedAt;
        FlowerState state;
        bytes32 vaultCommitment;
        bytes32 recipientHash;
        bytes32 keyHash;
    }

    error InvalidInactivityWindow();
    error InvalidOwner();
    error EmptyCipherHash();
    error EmptyVaultCommitment();
    error GardenExpired(uint256 deadline);
    error GardenStillAlive(uint256 deadline);
    error GardenNotGrowing();
    error FlowerNotFound();
    error FlowerNotGrowing();

    event GardenPlanted(
        address indexed owner,
        uint256 indexed flowerId,
        bytes32 indexed cipherHash,
        bytes32 publicMetaHash,
        uint64 plantedAt
    );
    event Heartbeat(address indexed owner, uint32 count, uint64 timestamp);
    event GardenEternallySealed(
        address indexed owner,
        uint256 indexed flowerId,
        address indexed witness,
        uint64 sealedAt
    );
    event VaultRegistered(
        address indexed owner,
        uint256 indexed flowerId,
        bytes32 vaultCommitment,
        bytes32 recipientHash
    );

    uint64 public immutable inactivityWindow;

    mapping(address owner => Garden garden) private gardens;
    mapping(address owner => Flower[] flowers) private gardenFlowers;

    constructor(uint64 inactivityWindow_) {
        if (inactivityWindow_ == 0) revert InvalidInactivityWindow();
        inactivityWindow = inactivityWindow_;
    }

    function plant(
        bytes32 cipherHash,
        bytes32 publicMetaHash,
        bytes32 vaultCommitment,
        bytes32 recipientHash,
        bytes32 keyHash
    ) external returns (uint256 flowerId) {
        if (cipherHash == bytes32(0)) revert EmptyCipherHash();

        Garden storage garden = gardens[msg.sender];
        if (garden.heartbeatCount > 0 && hasGrowing(msg.sender)) {
            uint256 deadline = uint256(garden.lastHeartbeat) + inactivityWindow;
            if (block.timestamp > deadline) revert GardenExpired(deadline);
        }

        uint64 timestamp = uint64(block.timestamp);
        Flower[] storage flowers = gardenFlowers[msg.sender];
        flowers.push(
            Flower({
                cipherHash: cipherHash,
                publicMetaHash: publicMetaHash,
                plantedAt: timestamp,
                sealedAt: 0,
                state: FlowerState.GROWING,
                vaultCommitment: vaultCommitment,
                recipientHash: recipientHash,
                keyHash: keyHash
            })
        );

        flowerId = flowers.length - 1;
        if (garden.plantedAt == 0) garden.plantedAt = timestamp;
        garden.flowerCount = uint32(flowers.length);
        garden.lastHeartbeat = timestamp;
        garden.heartbeatCount += 1;

        emit GardenPlanted(msg.sender, flowerId, cipherHash, publicMetaHash, timestamp);
        emit Heartbeat(msg.sender, garden.heartbeatCount, timestamp);
        if (vaultCommitment != bytes32(0)) {
            emit VaultRegistered(msg.sender, flowerId, vaultCommitment, recipientHash);
        }
    }

    function heartbeat() external {
        Garden storage garden = gardens[msg.sender];
        if (!hasGrowing(msg.sender)) revert GardenNotGrowing();

        uint256 deadline = uint256(garden.lastHeartbeat) + inactivityWindow;
        if (block.timestamp > deadline) revert GardenExpired(deadline);

        uint64 timestamp = uint64(block.timestamp);
        garden.heartbeatCount += 1;
        garden.lastHeartbeat = timestamp;

        emit Heartbeat(msg.sender, garden.heartbeatCount, timestamp);
    }

    function setVault(
        uint256 flowerId,
        bytes32 vaultCommitment,
        bytes32 recipientHash,
        bytes32 keyHash
    ) external {
        Flower storage flower = _flower(msg.sender, flowerId);
        if (flower.state != FlowerState.GROWING) revert FlowerNotGrowing();
        if (vaultCommitment == bytes32(0)) revert EmptyVaultCommitment();

        flower.vaultCommitment = vaultCommitment;
        flower.recipientHash = recipientHash;
        flower.keyHash = keyHash;

        emit VaultRegistered(msg.sender, flowerId, vaultCommitment, recipientHash);
    }

    function sealEternally(address owner, uint256 flowerId) external {
        if (owner == address(0)) revert InvalidOwner();
        Flower storage flower = _flower(owner, flowerId);
        if (flower.state != FlowerState.GROWING) revert FlowerNotGrowing();

        uint256 deadline = uint256(gardens[owner].lastHeartbeat) + inactivityWindow;
        if (block.timestamp <= deadline) revert GardenStillAlive(deadline);

        uint64 timestamp = uint64(block.timestamp);
        flower.sealedAt = timestamp;
        flower.state = FlowerState.ETERNAL;

        emit GardenEternallySealed(owner, flowerId, msg.sender, timestamp);
    }

    /// @notice Seals every GROWING flower of `owner` once the shared window has expired.
    function sealExpired(address owner) external returns (uint256 sealedCount) {
        if (owner == address(0)) revert InvalidOwner();
        if (!hasGrowing(owner)) revert GardenNotGrowing();

        Garden storage garden = gardens[owner];
        uint256 deadline = uint256(garden.lastHeartbeat) + inactivityWindow;
        if (block.timestamp <= deadline) revert GardenStillAlive(deadline);

        uint64 timestamp = uint64(block.timestamp);
        Flower[] storage flowers = gardenFlowers[owner];
        for (uint256 index = 0; index < flowers.length; index += 1) {
            if (flowers[index].state != FlowerState.GROWING) continue;
            flowers[index].sealedAt = timestamp;
            flowers[index].state = FlowerState.ETERNAL;
            sealedCount += 1;
            emit GardenEternallySealed(owner, index, msg.sender, timestamp);
        }
    }

    function gardenOf(address owner) external view returns (Garden memory) {
        return gardens[owner];
    }

    function flowerOf(address owner, uint256 flowerId) external view returns (Flower memory) {
        if (flowerId >= gardenFlowers[owner].length) revert FlowerNotFound();
        return gardenFlowers[owner][flowerId];
    }

    function flowersOf(address owner) external view returns (Flower[] memory) {
        return gardenFlowers[owner];
    }

    function deadlineOf(address owner) external view returns (uint256) {
        Garden storage garden = gardens[owner];
        if (garden.heartbeatCount == 0) return 0;
        return uint256(garden.lastHeartbeat) + inactivityWindow;
    }

    function hasGrowing(address owner) public view returns (bool) {
        Flower[] storage flowers = gardenFlowers[owner];
        for (uint256 index = 0; index < flowers.length; index += 1) {
            if (flowers[index].state == FlowerState.GROWING) return true;
        }
        return false;
    }

    function canSeal(address owner, uint256 flowerId) external view returns (bool) {
        if (flowerId >= gardenFlowers[owner].length) return false;
        if (gardenFlowers[owner][flowerId].state != FlowerState.GROWING) return false;
        return block.timestamp > uint256(gardens[owner].lastHeartbeat) + inactivityWindow;
    }

    /// @notice True once the flower is sealed or has expired, including after `sealEternally`.
    function isRevealable(address owner, uint256 flowerId) external view returns (bool) {
        if (flowerId >= gardenFlowers[owner].length) return false;
        Flower storage flower = gardenFlowers[owner][flowerId];
        if (flower.state == FlowerState.ETERNAL) return true;
        return
            flower.state == FlowerState.GROWING &&
            block.timestamp > uint256(gardens[owner].lastHeartbeat) + inactivityWindow;
    }

    function _flower(address owner, uint256 flowerId) private view returns (Flower storage) {
        if (flowerId >= gardenFlowers[owner].length) revert FlowerNotFound();
        return gardenFlowers[owner][flowerId];
    }
}
