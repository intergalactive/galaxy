package Galaxy.Runtime.Core

public interface IFileEffectInvocation[TCall, TEdit class, TResult class] {
    func ToolName(call TCall) string?;
    func CreateEdit(path string, before string?, after string?) TEdit;
    func Denial(call TCall, path string, diff string, intention string, canOfferSessionApproval bool,
                newFileContents string?, preview TEdit) TResult?;
    func Success(call TCall, durationMs long, text string, diff string?, edit TEdit?) TResult;
    // error is the result's error field; nil uses text.
    func Failure(call TCall, durationMs long, text string, timedOut bool, error string?) TResult;
}
