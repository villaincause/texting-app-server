// returns display labels for work tasks vs study assignments
export function getWorkTerm(groupType) {
  const isWork = String(groupType || "").toUpperCase() === "WORK";
  return isWork
    ? {
        singular: "Task",
        plural: "Tasks",
        lowerSingular: "task",
        lowerPlural: "tasks",
      }
    : {
        singular: "Assignment",
        plural: "Assignments",
        lowerSingular: "assignment",
        lowerPlural: "assignments",
      };
}
