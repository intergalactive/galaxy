package Galaxy.Sdk

import System

internal interface IGalaxyRecoverySupervisor {
    func OnUnexpectedConnectionLoss(cause Exception);
    func CancelRecovery();
}
