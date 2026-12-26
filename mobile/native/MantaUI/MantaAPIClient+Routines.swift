import Foundation

extension MantaAPIClient {
    /// `routines:get`: the routine and its newest runs. A deleted one throws the box's own sentence
    /// (`RoutineWords.isGone`).
    func routineDetail(id: String) async throws -> RoutineDetailInfo {
        try await callRequired("routines:get", args: [id], as: RoutineDetailInfo.self)
    }

    func routineRunNow(id: String) async throws -> RoutineRunNowResult {
        try await callRequired("routines:run-now", args: [id], as: RoutineRunNowResult.self)
    }
}
