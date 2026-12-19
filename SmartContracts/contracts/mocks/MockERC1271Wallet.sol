// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IRegistry {
    function registerUser() external;
}

/// @dev Test double for a contract wallet (a multisig, for instance): it
///      accepts a signature if its single owner made it, as ERC-1271 wallets do.
contract MockERC1271Wallet {
    address public immutable owner;

    constructor(address _owner) {
        owner = _owner;
    }

    function register(address registry) external {
        IRegistry(registry).registerUser();
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        if (sig.length != 65) return 0xffffffff;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        return ecrecover(hash, v, r, s) == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}
