// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IRegistryReader {
    function hasRole(bytes32 role, address account) external view returns (bool);
    function ADMIN_ROLE() external view returns (bytes32);
    function userCount() external view returns (uint256);
    function userAt(uint256 index) external view returns (address);
    function nextAssetId() external view returns (uint256);
    function assetToOwner(uint256 id) external view returns (address);
    function assets(uint256 id) external view returns (
        uint256 id_, string memory name, uint8 status, uint256 createdAt, bool exists
    );
}

/**
 * @title RegistryViews
 * @notice Admin aggregate reads, kept out of AssetRegistry so the registry stays under the 24,576 byte
 *         limit. Stateless and not upgradeable: it only reads the registry's public getters, so a
 *         newer version is deployed next to it and the Frontend switches address. Every call is
 *         restricted to registry admins, the same audience as the registry's own getAllUsers.
 */
contract RegistryViews {
    IRegistryReader public immutable registry;

    struct AssetInfo {
        uint256 id;
        string name;
    }

    struct UserAssets {
        address user;
        AssetInfo[] assets;
    }

    constructor(address _registry) {
        registry = IRegistryReader(_registry);
    }

    modifier onlyRegistryAdmin() {
        require(registry.hasRole(registry.ADMIN_ROLE(), msg.sender), "Not an admin");
        _;
    }

    /// @notice Every existing asset, in id order.
    function getAllAssets() external view onlyRegistryAdmin returns (AssetInfo[] memory) {
        return _existingAssets();
    }

    /// @notice Every registered user with the assets they currently own.
    function getAllUsersWithAssets() external view onlyRegistryAdmin returns (UserAssets[] memory) {
        AssetInfo[] memory all = _existingAssets();
        uint256 len = registry.userCount();
        UserAssets[] memory result = new UserAssets[](len);
        for (uint256 i = 0; i < len; i++) {
            address user = registry.userAt(i);
            AssetInfo[] memory owned = new AssetInfo[](all.length);
            uint256 n;
            for (uint256 j = 0; j < all.length; j++) {
                if (registry.assetToOwner(all[j].id) == user) owned[n++] = all[j];
            }
            assembly { mstore(owned, n) }
            result[i] = UserAssets({user: user, assets: owned});
        }
        return result;
    }

    function _existingAssets() private view returns (AssetInfo[] memory all) {
        uint256 total = registry.nextAssetId();
        all = new AssetInfo[](total);
        uint256 count;
        for (uint256 id = 0; id < total; id++) {
            (, string memory name, , , bool exists) = registry.assets(id);
            if (exists) all[count++] = AssetInfo({id: id, name: name});
        }
        assembly { mstore(all, count) }
    }
}
