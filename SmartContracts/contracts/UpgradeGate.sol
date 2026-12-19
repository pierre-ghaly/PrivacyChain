// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IRegistryUpgrade {
    function upgradeToAndCall(address newImplementation, bytes calldata data) external payable;
    function hasRole(bytes32 role, address account) external view returns (bool);
}

/**
 * @title UpgradeGate
 * @notice The only account that can upgrade the AssetRegistry proxy once it is
 *         wired in with `setUpgradeGate`. It is not upgradeable itself, so a
 *         new registry implementation cannot rewrite it.
 *
 *         An upgrade is announced first (implementation, calldata hash,
 *         category) and can only be executed after `minDelay`. A BUSINESS
 *         upgrade also increments `upgradeEpoch`. From then on `isCurrent(user)`
 *         is false for every user until that user calls `approve()`, and the
 *         off-chain gateway (L2) releases a user's keys and data only while
 *         `isCurrent(user)` holds. That check reads this contract, not the
 *         registry, so a malicious registry implementation cannot switch it off.
 *
 *         Limits: the category is chosen by the registry admin, and the gate
 *         cannot stop a new implementation from misbehaving in ways that do
 *         not involve L2's keys. Both are mitigated only by the public
 *         announcement and the delay.
 *
 *         `implementation` records what the gate last installed. L2 compares it
 *         with the proxy's real implementation slot, so an upgrade that did not
 *         go through the gate is detectable from outside the registry.
 */
contract UpgradeGate {
    enum Category { MAINTENANCE, BUSINESS }

    struct Proposal {
        address implementation;
        bytes32 dataHash;
        Category category;
        uint64 executableAt;
        bool executed;
        bool cancelled;
    }

    bytes32 private constant ADMIN_ROLE = keccak256("ADMIN_ROLE");

    IRegistryUpgrade public immutable registry;
    uint256 public immutable minDelay;

    address public implementation;
    uint256 public upgradeEpoch;
    uint256 public proposalCount;
    mapping(uint256 => Proposal) public proposals;
    mapping(address => uint256) public approvedEpoch;

    event UpgradeAnnounced(
        uint256 indexed id, address indexed implementation, Category category, uint64 executableAt
    );
    event UpgradeCancelled(uint256 indexed id);
    event UpgradeExecuted(uint256 indexed id, Category category, uint256 upgradeEpoch);
    event UpgradeApproved(address indexed user, uint256 upgradeEpoch);

    modifier onlyAdmin() {
        require(registry.hasRole(ADMIN_ROLE, msg.sender), "Not an admin");
        _;
    }

    constructor(address _registry, uint256 _minDelay, address _currentImplementation) {
        registry = IRegistryUpgrade(_registry);
        minDelay = _minDelay;
        implementation = _currentImplementation;
    }

    function propose(address _implementation, bytes calldata _data, Category _category)
        external
        onlyAdmin
        returns (uint256 id)
    {
        require(_implementation.code.length > 0, "Not a contract");
        id = ++proposalCount;
        uint64 executableAt = uint64(block.timestamp + minDelay);
        proposals[id] = Proposal(_implementation, keccak256(_data), _category, executableAt, false, false);
        emit UpgradeAnnounced(id, _implementation, _category, executableAt);
    }

    function cancel(uint256 _id) external onlyAdmin {
        Proposal storage p = proposals[_id];
        require(p.implementation != address(0) && !p.executed && !p.cancelled, "Not pending");
        p.cancelled = true;
        emit UpgradeCancelled(_id);
    }

    function execute(uint256 _id, bytes calldata _data) external onlyAdmin {
        Proposal storage p = proposals[_id];
        require(p.implementation != address(0) && !p.executed && !p.cancelled, "Not pending");
        require(block.timestamp >= p.executableAt, "Delay has not elapsed");
        require(keccak256(_data) == p.dataHash, "Calldata differs from the announcement");
        p.executed = true;
        implementation = p.implementation;
        if (p.category == Category.BUSINESS) upgradeEpoch++;
        registry.upgradeToAndCall(p.implementation, _data);
        emit UpgradeExecuted(_id, p.category, upgradeEpoch);
    }

    /// @notice Called by the registry when someone registers. A user who registers after an
    ///         upgrade is already on the new version, so only earlier users need to approve it.
    function noteRegistration(address _user) external {
        require(msg.sender == address(registry), "Only the registry");
        approvedEpoch[_user] = upgradeEpoch;
    }

    /// @notice The caller accepts the current version of the platform's business logic.
    function approve() external {
        approvedEpoch[msg.sender] = upgradeEpoch;
        emit UpgradeApproved(msg.sender, upgradeEpoch);
    }

    /// @notice False after a BUSINESS upgrade until the user has approved it.
    function isCurrent(address _user) external view returns (bool) {
        return approvedEpoch[_user] >= upgradeEpoch;
    }
}
