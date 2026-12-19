// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AssetRegistry} from "../AssetRegistry.sol";

/// @dev Test double for a malicious implementation that drops the gate check.
contract MockPermissiveRegistry is AssetRegistry {
    function _authorizeUpgrade(address) internal view override {}
}
