"""The typed client for the Tempora API: one method per call, every answer a Result that never raises.

The MCP client is in `temporalabs_client.mcp`. Every named shape of the API is in `temporalabs_client.models`.
"""

from ._evm import SERVED_CHAINS
from ._result import Err, Ok, Result
from ._stream import StreamEvent, StreamItem
from ._version import VERSION
from .check import (
    BundleCheck,
    StepCheck,
    StepsCheck,
    VaultCall,
    VaultIntent,
    VaultOnChain,
    check_bundle,
    check_step,
    check_steps,
)
from .check_portfolio import (
    PortfolioDepositCheck,
    PortfolioDepositIntent,
    PortfolioTotal,
    PortfolioWithdrawalCheck,
    PortfolioWithdrawalIntent,
    check_portfolio_deposit,
    check_portfolio_withdrawal,
)
from .client import Client, create_client
from .generated import models
from .generated.models import ApiError, Request, Step, Token
from .generated.spec import API_VERSION, CLIENT_KEY_HEADER
from .sign_in import SignedIn, SignInClient, sign_in, with_owner_retry
from .sign_in_check import SignInCheck, sign_in_check

__version__ = VERSION

__all__ = [
    "API_VERSION",
    "CLIENT_KEY_HEADER",
    "SERVED_CHAINS",
    "ApiError",
    "BundleCheck",
    "Client",
    "Err",
    "Ok",
    "PortfolioDepositCheck",
    "PortfolioDepositIntent",
    "PortfolioTotal",
    "PortfolioWithdrawalCheck",
    "PortfolioWithdrawalIntent",
    "Request",
    "Result",
    "SignInCheck",
    "SignInClient",
    "SignedIn",
    "Step",
    "StepCheck",
    "StepsCheck",
    "StreamEvent",
    "StreamItem",
    "Token",
    "VaultCall",
    "VaultIntent",
    "VaultOnChain",
    "__version__",
    "check_bundle",
    "check_portfolio_deposit",
    "check_portfolio_withdrawal",
    "check_step",
    "check_steps",
    "create_client",
    "models",
    "sign_in",
    "sign_in_check",
    "with_owner_retry",
]
